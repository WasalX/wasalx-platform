import type { MessageDictionary } from "../../translate.ts";

export const englishTenantMessages = {
  "tenant.health.title": "Health",
  "tenant.health.operational": "Healthy",
  "tenant.health.degraded": "Needs attention",
  "tenant.health.connections": "Numbers",
  "tenant.health.deliveryRate": "Delivery",
  "tenant.health.deliveryQueue": "Queue",
  "tenant.health.helpDesk": "Help desk",
  "tenant.metaNumberRelease.title": "Release this number",
  "tenant.metaNumberRelease.loading": "Checking the number…",
  "tenant.metaNumberRelease.review":
    "Release it to connect it again as a new number, here or in another workspace.",
  "tenant.metaNumberRelease.disconnectPending":
    "The number is still disconnecting. You can release it when that finishes.",
  "tenant.metaNumberRelease.released":
    "Number released. Connect it again as a new number.",
  "tenant.metaNumberRelease.audit":
    "The audit log records who released the number.",
  "tenant.metaNumberRelease.action": "Release",
  "tenant.metaNumberRelease.refresh": "Check again",
  "tenant.metaNumberRelease.confirmTitle": "Release this number?",
  "tenant.metaNumberRelease.confirmBody":
    "WasalX lets go of this number, so it can be connected again as a new one. Conversations stay.",
  "tenant.metaNumberRelease.cancel": "Not now",
  "tenant.metaNumberRelease.close": "Close and check later",
  "tenant.metaNumberRelease.releasing": "Releasing the number…",
  "tenant.metaNumberRelease.retry": "Try the same request again",
  "tenant.metaNumberRelease.storage":
    "This browser cannot keep the request, so nothing can be sent. Allow storage for this tab, then check the saved status.",
  "tenant.metaNumberRelease.bindingChanged":
    "The saved request is for different number details, so nothing can be sent. Check the saved status and ask an administrator to look at the number.",
  "tenant.metaNumberRelease.error.unavailable":
    "Saved status is unavailable. Check it again before releasing the number.",
  "tenant.metaNumberRelease.error.unknown":
    "We do not know yet if the number was released. Check the saved status. Trying again uses the same request.",
  "tenant.metaNumberRelease.error.reauthenticate":
    "Sign in again to release this number. Your request is saved and waits for you to confirm it.",
  "tenant.metaNumberRelease.error.forbidden":
    "You cannot release this number. Ask a workspace owner or administrator.",
  "tenant.metaNumberRelease.error.invalid":
    "The release was not accepted. Check the saved status and the number before you confirm again.",
  "tenant.metaNumberRelease.error.notFound":
    "You can no longer open this number. Go back to Numbers and check the workspace.",
  "tenant.metaNumberRelease.error.notReady":
    "Something about this number changed. Check the saved status and wait until everything finishes.",
  "tenant.audit.action.metaNumberReleased": "released a disconnected number",
  "tenant.metaLegacy.title": "Move to another Meta account",
  "tenant.metaLegacy.open": "Review move",
  "tenant.metaLegacy.hide": "Close",
  "tenant.metaLegacy.boundary":
    "Moving a number is not available right now. Preparing it here does not move it.",
  "tenant.metaLegacy.qualificationOnly":
    "You can only practise here. The number does not move.",
  "tenant.metaLegacy.readOnly":
    "Only an owner or administrator can change this.",
  "tenant.metaLegacy.loading": "Loading review…",
  "tenant.metaLegacy.refresh": "Refresh",
  "tenant.metaLegacy.prepare": "Prepare move",
  "tenant.metaLegacy.unavailable":
    "A move cannot be prepared yet. Copy the templates to the other account first.",
  "tenant.metaLegacy.source": "From",
  "tenant.metaLegacy.target": "To",
  "tenant.metaLegacy.unnamed": "Unnamed account",
  "tenant.metaLegacy.expires": "Valid until:",
  "tenant.metaLegacy.pending":
    "We are not sure your last request finished. The number is never registered twice.",
  "tenant.metaLegacy.resolve": "Check again",
  "tenant.metaLegacy.finishCancel": "Finish cancelling",
  "tenant.metaLegacy.observe": "Check account",
  "tenant.metaLegacy.reviewRegister": "Move number",
  "tenant.metaLegacy.confirmRegister": "Move number now",
  "tenant.metaLegacy.reconcile": "Finish move",
  "tenant.metaLegacy.cancel": "Cancel move",
  "tenant.metaLegacy.back": "Not now",
  "tenant.metaLegacy.confirmTitle": "Move this number?",
  "tenant.metaLegacy.confirmBody":
    "This cannot be cancelled once it starts, and it is not sent again if the result is unknown.",
  "tenant.metaLegacy.impact.pause":
    "Moving pauses all {count} numbers of the current account.",
  "tenant.metaLegacy.impact.history":
    "History stays, including {flows} bot versions and {templates} templates.",
  "tenant.metaLegacy.impact.paused":
    "The number stays paused after the move. You turn it on separately.",
  "tenant.metaLegacy.activation":
    "The number was moved and is paused. Turn it on after the routing, access and payment checks pass.",
  "tenant.metaLegacy.payment.CUSTOMER":
    "You pay Meta. This does not check the payment.",
  "tenant.metaLegacy.payment.WASALX_MANAGED":
    "WasalX handles billing, once that is approved separately.",
  "tenant.metaLegacy.authorization.open": "Allow access to the other account",
  "tenant.metaLegacy.authorization.hide": "Hide account access",
  "tenant.metaLegacy.authorization.name": "Allow the move",
  "tenant.metaLegacy.error.permission":
    "Your access or workspace changed. Sign in with the first account to see the saved request.",
  "tenant.metaLegacy.error.load":
    "The result is not confirmed. Refresh to check. Your request is saved.",
  "tenant.metaLegacy.error.storage":
    "This browser cannot keep the request, so changes are off. Allow storage, then close and open this again.",
  "tenant.metaLegacy.error.unsupported":
    "Moving a number is not available here.",
  "tenant.metaLegacy.error.expired":
    "This check is out of date. Refresh before you continue.",
  "tenant.metaLegacy.notice.noEffect":
    "Your request was not accepted. Nothing was done at Meta.",
  "tenant.metaLegacy.notice.settled":
    "Your request is confirmed. See the result of the move below.",
  "tenant.metaLegacy.notice.superseded":
    "Something newer replaced this cancellation, so it was not confirmed.",
  "tenant.metaLegacy.state.REVIEW": "Ready to check",
  "tenant.metaLegacy.state.PREREQUISITE_REQUIRED": "Not ready",
  "tenant.metaLegacy.state.AUTHORIZATION_REQUIRED": "Account access needed",
  "tenant.metaLegacy.state.READY": "Ready to move",
  "tenant.metaLegacy.state.REGISTERING": "Moving",
  "tenant.metaLegacy.state.OUTCOME_UNKNOWN": "Move not confirmed",
  "tenant.metaLegacy.state.READBACK_REQUIRED": "Account check needed",
  "tenant.metaLegacy.state.RECONCILED_PAUSED": "Moved, paused",
  "tenant.metaLegacy.state.CANCELLED": "Cancelled",
  "tenant.metaLegacy.state.HELD": "On hold",
  "tenant.metaLegacy.outcome.ATTEMPTED":
    "The move was tried once. It cannot be repeated.",
  "tenant.metaLegacy.outcome.UNKNOWN":
    "We do not know if the move worked. It cannot be repeated.",
  "tenant.metaLegacy.outcome.SUCCEEDED":
    "Meta moved the number. You still need to finish it here and turn it on.",
  "tenant.metaLegacy.outcome.REJECTED":
    "Meta refused the move. This attempt cannot be used again.",
  "tenant.metaLegacy.reason.LEGACY_PROVIDER_CONTRACT_UNAVAILABLE":
    "Moving a number is not available yet.",
  "tenant.metaLegacy.reason.CUSTOMER_TRANSFER_CONTRACT_UNAVAILABLE":
    "Moving a number you pay for is not available yet.",
  "tenant.metaLegacy.reason.PHONE_MAPPING_UNAVAILABLE":
    "We could not confirm which number this is.",
  "tenant.metaLegacy.reason.CURRENT_PERMISSION_REQUIRED":
    "An owner or administrator must do this.",
  "tenant.metaLegacy.reason.CURRENT_SCOPE_CHANGED":
    "The account changed since the check.",
  "tenant.metaLegacy.reason.DESTINATION_AUTHORIZATION_REQUIRED":
    "Allow access to the other account.",
  "tenant.metaLegacy.reason.DESTINATION_ACCESS_EXPIRED":
    "Access to the other account expired. Renew it. Do not move the number again.",
  "tenant.metaLegacy.reason.PAYMENT_REVIEW_REQUIRED":
    "Payment still needs a check.",
  "tenant.metaLegacy.reason.TEMPLATES_UNREADY":
    "Required templates are not ready.",
  "tenant.metaLegacy.reason.TEMPLATE_COPY_UNRESOLVED":
    "We do not know yet if the templates were copied.",
  "tenant.metaLegacy.reason.SOURCE_TWO_STEP_REVIEW_REQUIRED":
    "Check two-step verification on the current account.",
  "tenant.metaLegacy.reason.ACTIVE_EFFECTS_PENDING":
    "Other changes to the account must finish first.",
  "tenant.metaLegacy.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "Meta has not confirmed the result yet.",
  "tenant.metaLegacy.reason.PROVIDER_READ_UNAVAILABLE":
    "The status at Meta could not be read.",
  "tenant.metaLegacy.reason.REGISTRATION_REJECTED": "Meta refused the move.",
  "tenant.metaLegacy.reason.PRIVACY_HELD":
    "A privacy request must finish first.",
  "tenant.metaSignup.legacy.title": "Allow access to the other account",
  "tenant.metaSignup.legacy.body":
    "Choose the account you checked. The number does not move yet.",
  "tenant.metaSignup.legacy.billing": "Giving access does not change who pays or approve any funding.",
  "tenant.metaSignup.legacy.held": "New steps are on hold. You can still check the status or cancel.",
  "tenant.metaSignup.legacy.choose": "Choose the account",
  "tenant.metaSignup.legacy.prepare": "Continue",
  "tenant.metaSignup.legacy.select": "Check this account",
  "tenant.metaSignup.legacy.back": "Back to the move",
  "tenant.metaSignup.legacy.status.SELECTION_REQUIRED":
    "Choose the account you checked.",
  "tenant.metaSignup.legacy.status.PROVISIONING": "Saving access…",
  "tenant.metaSignup.legacy.status.COMPLETED":
    "Access works. The number has not moved yet.",
  "tenant.metaSignup.legacy.status.UNCONFIRMED":
    "Access is not confirmed. Check its status.",
  "tenant.workspaceAccess.title": "Case accounts",
  "tenant.workspaceAccess.body":
    "Links each person to their account in the help desk. Teams decide which cases they see.",
  "tenant.workspaceAccess.onboarding":
    "An invitation does not create a sign-in account. If someone has none, ask whoever manages sign-in to create it with the invited email. The person then sets up two-step sign-in and uses the same invitation.",
  "tenant.workspaceAccess.error":
    "Case accounts could not be checked. Reload, and fix any problem shown before you try again.",
  "tenant.workspaceAccess.disabled":
    "Linking is off. Help desk accounts are managed there.",
  "tenant.workspaceAccess.enable": "Link accounts",
  "tenant.workspaceAccess.enableDetail":
    "Everyone below, and everyone who joins later, is linked to a help desk account. Owners and administrators become administrators and agents there. Supervisors and agents become agents. Auditors get no account. If someone’s role changes or they lose access here, the same happens there and they are signed out. Team access stays as it is. If an account with the same email already exists, you choose whether to link it.",
  "tenant.workspaceAccess.former": "Former member",
  "tenant.workspaceAccess.revoked":
    "This person has no access here. Changes to their linked account may still need to be confirmed. Accounts that were never linked are managed in the help desk.",
  "tenant.workspaceAccess.review": "Review account link",
  "tenant.workspaceAccess.adoptDetail":
    "Check that this account belongs to the same person. It gets their role here and keeps its teams. An account linked to someone else cannot be used.",
  "tenant.workspaceAccess.account": "Help desk account",
  "tenant.workspaceAccess.select": "Select an account",
  "tenant.workspaceAccess.prerequisite": "What did you fix?",
  "tenant.workspaceAccess.noSecrets": "Do not write passwords or keys.",
  "tenant.workspaceAccess.confirm":
    "I checked the person, the role and the access they already have.",
  "tenant.workspaceAccess.apply": "Apply",
  "tenant.workspaceAccess.state.PENDING": "Linking account",
  "tenant.workspaceAccess.state.READY":
    "Account updated. Access is checked separately",
  "tenant.workspaceAccess.state.ADOPTION_REQUIRED":
    "An account already exists. An owner must check it",
  "tenant.workspaceAccess.state.CONFLICT":
    "This account is linked to someone else. Fix that first",
  "tenant.workspaceAccess.state.PROTECTED":
    "Protected account. Managed in the help desk",
  "tenant.workspaceAccess.state.UNAVAILABLE":
    "Not confirmed. Check that the help desk is working",
  "tenant.workspaceAccess.enabled": "Linking is on.",
  "tenant.workspaceAccess.requested":
    "Change requested. The status updates when it is done.",
  "tenant.workspaceAccess.unavailable":
    "The help desk is not connected, so accounts cannot be linked.",
  "tenant.workspaceAccess.ownerOnly":
    "Only a workspace owner can link accounts.",
  "tenant.workspaceAccess.empty": "No one is waiting for an account.",
  "tenant.workspaceAccess.noCandidates":
    "No help desk account can be linked to this person. Check the account there, then reload.",
  "tenant.workspaceAccess.loadMore": "Load more accounts",
  "tenant.workspaceAccess.loadMoreCandidates":
    "Load more accounts to choose from",
  "tenant.metaTemplates.title": "Message templates",
  "tenant.metaTemplates.notice.superseded":
    "Something newer replaced this close request, so nothing was closed.",
  "tenant.metaTemplates.finishCancel": "Finish closing",
  "tenant.metaTemplates.closeHelp":
    "Discarding a comparison keeps templates that were already copied. If the result of a copy is not known, it cannot be discarded or repeated.",
  "tenant.metaTemplates.open": "Copy to another number",
  "tenant.metaTemplates.hide": "Close",
  "tenant.metaTemplates.boundary":
    "Copying templates does not move your number or start sending messages.",
  "tenant.metaTemplates.readOnly":
    "Only an owner or administrator can copy templates.",
  "tenant.metaTemplates.loading": "Loading templates…",
  "tenant.metaTemplates.refresh": "Refresh",
  "tenant.metaTemplates.source": "From",
  "tenant.metaTemplates.target": "To",
  "tenant.metaTemplates.chooseTarget": "Choose a number",
  "tenant.metaTemplates.unnamed": "Unnamed number",
  "tenant.metaTemplates.prepare": "Compare templates",
  "tenant.metaTemplates.noTargets":
    "No other number can receive templates. Check its Meta account access first.",
  "tenant.metaTemplates.unavailable":
    "Templates cannot be copied from this number right now.",
  "tenant.metaTemplates.pending":
    "We are not sure your last request finished. Nothing is sent twice.",
  "tenant.metaTemplates.resolve": "Check again",
  "tenant.metaTemplates.observed": "Last checked:",
  "tenant.metaTemplates.templates": "Templates",
  "tenant.metaTemplates.selectionHelp":
    "You can copy up to 500 templates at a time. Templates that already exist are not replaced.",
  "tenant.metaTemplates.noTemplates": "No templates found.",
  "tenant.metaTemplates.observe": "Compare again",
  "tenant.metaTemplates.reconcile": "Check readiness",
  "tenant.metaTemplates.reviewCopy": "Copy selected",
  "tenant.metaTemplates.confirmCopy": "Copy templates",
  "tenant.metaTemplates.cancelPlan": "Discard comparison",
  "tenant.metaTemplates.back": "Not now",
  "tenant.metaTemplates.confirmTitle": "Copy these templates?",
  "tenant.metaTemplates.confirmBody":
    "Only the templates below are copied. Other changes to these accounts may wait until the copy is confirmed.",
  "tenant.metaTemplates.error.permission":
    "Your access or workspace changed. Sign in with the first account and refresh to see the saved request.",
  "tenant.metaTemplates.error.load":
    "The result is not confirmed. Refresh to check. Your request is saved.",
  "tenant.metaTemplates.error.storage":
    "This browser cannot keep the request, so changes are off. Allow storage to continue.",
  "tenant.metaTemplates.error.unsupported":
    "Copying templates is not available here.",
  "tenant.metaTemplates.error.expired":
    "This comparison expired. Compare again before you copy.",
  "tenant.metaTemplates.notice.noEffect":
    "Your request was not accepted. Nothing was done at Meta.",
  "tenant.metaTemplates.notice.settled":
    "Your request is confirmed. See the templates below.",
  "tenant.metaTemplates.state.PENDING": "Comparing",
  "tenant.metaTemplates.state.REVIEW": "Choose what to copy",
  "tenant.metaTemplates.state.COPYING": "Copying",
  "tenant.metaTemplates.state.PARTIAL": "Some templates were copied",
  "tenant.metaTemplates.state.OUTCOME_UNKNOWN": "Copy not confirmed",
  "tenant.metaTemplates.state.READY": "Templates are ready",
  "tenant.metaTemplates.state.HELD": "Needs a check",
  "tenant.metaTemplates.state.CANCELLED": "Discarded",
  "tenant.metaTemplates.compatibility.EQUIVALENT": "Already there",
  "tenant.metaTemplates.compatibility.MISSING": "Not there yet",
  "tenant.metaTemplates.compatibility.DIFFERENT": "Same name, different text",
  "tenant.metaTemplates.compatibility.UNSUPPORTED": "Cannot be copied",
  "tenant.metaTemplates.compatibility.UNAVAILABLE": "Details not available",
  "tenant.metaTemplates.copyOutcome.ATTEMPTED":
    "The copy was tried. We do not know yet if it worked.",
  "tenant.metaTemplates.copyOutcome.UNKNOWN":
    "We do not know if the copy worked. It cannot be repeated.",
  "tenant.metaTemplates.copyOutcome.SUCCEEDED":
    "The templates were copied. Readiness is checked separately.",
  "tenant.metaTemplates.copyOutcome.REJECTED":
    "Meta refused the copy. Check the reason before you start again.",
  "tenant.metaTemplates.reason.CURRENT_PERMISSION_REQUIRED":
    "An owner or administrator must do this.",
  "tenant.metaTemplates.reason.BINDING_CHANGED":
    "The number changed. Check its access.",
  "tenant.metaTemplates.reason.ACCOUNT_ACCESS_UNVERIFIED":
    "Access to the account is not checked yet.",
  "tenant.metaTemplates.reason.SAME_BUSINESS_UNVERIFIED":
    "Both accounts still need a check.",
  "tenant.metaTemplates.reason.INVENTORY_INCOMPLETE":
    "Not all templates could be read, so copying is off.",
  "tenant.metaTemplates.reason.DEPENDENCIES_CHANGED":
    "The account changed. Compare again.",
  "tenant.metaTemplates.reason.UNSUPPORTED_TEMPLATE":
    "Some templates cannot be copied.",
  "tenant.metaTemplates.reason.TARGET_CONTENT_CHANGED":
    "The other number’s templates changed. Look at the new comparison.",
  "tenant.metaTemplates.reason.TARGET_NOT_APPROVED":
    "Meta has not approved the copied templates yet.",
  "tenant.metaTemplates.reason.COPY_PARTIAL":
    "Only some templates were copied. Do not copy the rest again.",
  "tenant.metaTemplates.reason.COPY_OUTCOME_UNRESOLVED":
    "We do not know yet if the copy worked.",
  "tenant.metaTemplates.reason.SIGNED_TEMPLATE_CHANGE":
    "Meta says a template changed. Compare again.",
  "tenant.metaTemplates.reason.RUNTIME_UNQUALIFIED":
    "Copying templates is not ready here.",
  "tenant.metaTemplates.reason.PROVIDER_READ_UNAVAILABLE":
    "The templates could not be read from Meta.",

  "tenant.metaSignup.addAccess.purposeLabel":
    "How would you like to connect this number?",
  "tenant.metaSignup.addAccess.purpose.NEW_NUMBER":
    "Set up a new number, or one from the WhatsApp Business app",
  "tenant.metaSignup.addAccess.purpose.ADD_ACCESS":
    "Add a number that is already registered with Meta",
  "tenant.metaSignup.addAccess.title": "Add a registered number",
  "tenant.metaSignup.addAccess.body": "Choose a number that is already registered with Meta and that you are allowed to manage. WasalX saves access and keeps it paused. The number does not move and no messages start.",
  "tenant.metaSignup.addAccess.billing": "You manage payment directly with Meta. The account owner, who actually pays and the payment method still need a separate check.",
  "tenant.metaSignup.addAccess.prepare": "Prepare access setup",
  "tenant.metaSignup.addAccess.choose": "Choose the registered number",
  "tenant.metaSignup.addAccess.select": "Save access and keep paused",
  "tenant.metaSignup.addAccess.reviewExisting": "Open number: {name}",
  "tenant.metaSignup.addAccess.next":
    "Open the number. Check routing and payment before you turn it on. No bot was turned on.",
  "tenant.metaSignup.addAccess.status.SELECTION_REQUIRED": "Access confirmed. Choose the number to save.",
  "tenant.metaSignup.addAccess.status.PROVISIONING":
    "Saving access. The number stays paused…",
  "tenant.metaSignup.addAccess.status.COMPLETED":
    "Access saved. The number is paused. Sending, receiving and payment have not been checked.",
  "tenant.metaSignup.addAccess.status.UNCONFIRMED": "The saved access is not confirmed. Check the saved status before you change anything else.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_ACTIVATION_REQUIRED":
    "This number is saved and paused. Check routing and payment before you turn it on.",
  "tenant.metaSignup.reason.META_SIGNUP_ADD_ACCESS_STAGE_CHANGED":
    "This setup changed and cannot be continued or cancelled. Check the number.",
  "tenant.connection.accountPreview.title": "Change who pays or the currency",
  "tenant.connection.accountPreview.boundary": "A preview changes nothing at Meta. The change itself is a separate step that you confirm.",
  "tenant.connection.accountPreview.loading": "Loading…",
  "tenant.connection.accountPreview.empty": "Choose what you want to change.",
  "tenant.connection.accountPreview.enrollFirst":
    "Check this number and choose who pays now before you ask for a preview.",
  "tenant.connection.accountPreview.state.PENDING": "Checking the account…",
  "tenant.connection.accountPreview.state.PREVIEW": "Check these details before you ask for the change.",
  "tenant.connection.accountPreview.state.BLOCKED": "Preview saved. Some items still need a check.",
  "tenant.connection.accountPreview.state.EXPIRED": "This preview expired. Check the account again before you rely on it.",
  "tenant.connection.accountPreview.state.CANCELLED": "Preview closed. Nothing changed.",
  "tenant.connection.accountPreview.current": "Now",
  "tenant.connection.accountPreview.requested": "After the change",
  "tenant.connection.accountPreview.actualPayer": "Who actually pays",
  "tenant.connection.accountPreview.unknown": "Not verified",
  "tenant.connection.accountPreview.mode.CUSTOMER": "You pay Meta",
  "tenant.connection.accountPreview.mode.WASALX_MANAGED": "WasalX handles billing",
  "tenant.connection.accountPreview.mode.UNSELECTED": "Payer not chosen",
  "tenant.connection.accountPreview.affected": "Numbers included",
  "tenant.connection.accountPreview.unavailableConnection":
    "Number no longer available",
  "tenant.connection.accountPreview.inventory.COMPLETE": "All numbers of the account were read.",
  "tenant.connection.accountPreview.inventory.INCOMPLETE": "Not every number of the account could be checked.",
  "tenant.connection.accountPreview.inventory.UNAVAILABLE": "The account's numbers are not available.",
  "tenant.connection.accountPreview.externalCount": "Numbers outside this workspace: {count}.",
  "tenant.connection.accountPreview.sourceTemplates": "Templates in this account",
  "tenant.connection.accountPreview.affectedFlows": "Bot versions using templates or forms",
  "tenant.connection.accountPreview.compatibilityNotAssessed": "Templates and bots still need a check with the new account.",
  "tenant.connection.accountPreview.prerequisites": "Still to check",
  "tenant.connection.accountPreview.snapshot": "These details were saved earlier. Meta is checked again, and you confirm again, before anything changes there.",
  "tenant.connection.accountPreview.refresh": "Check account again",
  "tenant.connection.accountPreview.cancel": "Close preview",
  "tenant.connection.accountPreview.payer": "Who should pay Meta?",
  "tenant.connection.accountPreview.currency": "Billing currency",
  "tenant.connection.accountPreview.currencyHelp": "Three letters, such as SAR or USD. Meta may not offer it for this account.",
  "tenant.connection.accountPreview.prepare": "Preview the change",
  "tenant.connection.accountPreview.recover": "Check the saved status before you send another request.",
  "tenant.connection.accountPreview.checkStatus": "Check saved status",
  "tenant.connection.accountPreview.reason.CURRENCY_UNKNOWN":
    "The account's current currency could not be read.",
  "tenant.connection.accountPreview.reason.SAME_CURRENCY_TRANSITION_UNSUPPORTED":
    "Choose a different currency. You cannot change only who pays here.",
  "tenant.connection.accountPreview.reason.ACCOUNT_VARIANT_UNVERIFIED":
    "We could not confirm the account type.",
  "tenant.connection.accountPreview.reason.COEXISTENCE_UNSUPPORTED":
    "This is not available for numbers used in the WhatsApp Business app.",
  "tenant.connection.accountPreview.reason.AUTHORIZED_AGENT_UNSUPPORTED":
    "This is not available for Authorized Agent accounts at Meta.",
  "tenant.connection.accountPreview.reason.ADMIN_AUTHORITY_UNVERIFIED":
    "We could not confirm that you manage this account at Meta.",
  "tenant.connection.accountPreview.reason.PROVIDER_VERSION_UNQUALIFIED":
    "WasalX does not support this change yet.",
  "tenant.connection.accountPreview.reason.PHONE_SCOPE_INCOMPLETE":
    "Not all numbers of the account could be checked.",
  "tenant.connection.accountPreview.reason.EXTERNAL_PHONE_IMPACT":
    "The account has numbers outside this workspace. They would change too.",
  "tenant.connection.accountPreview.reason.LOCAL_SCOPE_CHANGED":
    "Some numbers changed. Check them, then preview again.",
  "tenant.connection.accountPreview.reason.TEMPLATE_INVENTORY_INCOMPLETE":
    "Templates and bots still need a check.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_UNAVAILABLE":
    "WasalX cannot handle billing for this account yet.",
  "tenant.connection.accountPreview.reason.MANAGED_ARRANGEMENT_STALE":
    "The WasalX billing approval needs to be renewed.",
  "tenant.connection.accountPreview.reason.PROVIDER_READ_UNAVAILABLE":
    "The account could not be read from Meta.",
  "tenant.connection.accountPreview.reason.CURRENT_BINDING_CHANGED":
    "This number’s access is out of date. Check the number first.",
  "tenant.connection.paymentPolicy.storage":
    "This browser cannot keep the request. Allow storage and open this number again before you continue.",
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
    "This saves your request. Sending waits until payment is checked.",

  "tenant.connection.paymentPolicy.title": "Who pays Meta",
  "tenant.connection.paymentPolicy.customer": "We pay Meta ourselves.",
  "tenant.connection.paymentPolicy.select": "Save",
  "tenant.connection.paymentPolicy.managed":
    "WasalX cannot pay for this account yet.",
  "tenant.connection.paymentPolicy.ready":
    "Saved. Payment and access are checked, so sending is on.",
  "tenant.connection.paymentPolicy.held":
    "Saved. Sending waits until access and payment are checked.",
  "tenant.connection.paymentPolicy.legacy":
    "Not chosen yet. This number works as before.",
  "tenant.connection.payment.title": "Payment method in Meta",
  "tenant.connection.payment.check": "Check now",
  "tenant.connection.payment.checking": "Checking…",
  "tenant.connection.payment.loading": "Loading…",
  "tenant.connection.payment.present": "Meta reports a payment method.",
  "tenant.connection.payment.none": "Meta does not report a payment method.",
  "tenant.connection.payment.unavailable":
    "Payment could not be checked. Try again when the number is working.",
  "tenant.connection.payment.held": "Check this number’s access first.",
  "tenant.connection.payment.empty": "Not checked yet.",
  "tenant.connection.payment.ownerReported":
    "Meta reports an account-owning business portfolio.",
  "tenant.connection.payment.checkedAt": "Last checked:",
  "tenant.connection.payment.limits":
    "This does not verify who pays, a payment card, or customer ownership. Manage payment settings in Meta.",
  "tenant.metaRouting.title": "Who answers in WhatsApp",
  "tenant.metaRouting.loading": "Loading…",
  "tenant.metaRouting.declarationUnknown": "The request is not confirmed. Refresh the status before you try again.",
  "tenant.metaRouting.readiness.OBSERVED_AWAITING_THREAD": "The setup was reviewed. WasalX still needs control of each conversation before it answers.",
  "tenant.metaRouting.readiness.LEGACY_COMPATIBILITY":
    "The number works as before. WasalX has not checked if another app also answers.",
  "tenant.metaRouting.readiness.PRIMARY_DELIVERY": "WasalX answers after a verified message from the customer. It does not take control from other apps.",
  "tenant.metaRouting.readiness.REVIEW_REQUIRED": "The WasalX team must review the setup before control can move between apps.",
  "tenant.metaRouting.declared": "Requested",
  "tenant.metaRouting.notDeclared": "Not requested",
  "tenant.metaRouting.hold": "When it is unclear which app is in control, WasalX holds the affected actions. It never takes control on its own.",
  "tenant.metaRouting.review": "Setup review",
  "tenant.metaRouting.revoked": "Review withdrawn",
  "tenant.metaRouting.current": "Matches the current setup",
  "tenant.metaRouting.superseded":
    "The number changed, so a new review is needed",
  "tenant.metaRouting.observedAt": "Reviewed",
  "tenant.metaRouting.provenance": "Source",
  "tenant.metaRouting.mode.LIVE": "Seen at Meta",
  "tenant.metaRouting.mode.SIMULATED": "Simulated, not real evidence",
  "tenant.metaRouting.roles": "Roles at Meta",
  "tenant.metaRouting.none": "Not available",
  "tenant.metaRouting.noReview": "No review yet.",
  "tenant.metaRouting.proofBoundary": "This is a saved request and review. It does not keep checking Meta, and it does not prove account ownership or payment.",
  "tenant.metaRouting.declare": "Ask to share with other apps",
  "tenant.metaRouting.refresh": "Refresh status",
  "tenant.metaRouting.inspect": "Who controls it",
  "tenant.metaRouting.threadTitle": "Who controls this conversation",
  "tenant.metaRouting.close": "Close",
  "tenant.metaRouting.cancel": "Cancel",
  "tenant.metaRouting.noninterference": "This changes which app is in control at Meta. The bot, the assigned person and pause in WasalX stay as they are.",
  "tenant.metaRouting.storageUnavailable": "This browser cannot save a record of the action, so sending is blocked. Keep this window open and refresh the status.",
  "tenant.metaRouting.outcomeHold": "An earlier request is not confirmed, so new ones are on hold. Refresh checks the first one and never sends it again.",
  "tenant.metaRouting.snapshot":
    "Everything is checked again when you confirm.",
  "tenant.metaRouting.noActions": "No requests yet.",
  "tenant.metaRouting.confirm": "Confirm: {action}",
  "tenant.metaRouting.effect": "This sends a request to Meta for this conversation. Check the action and who receives it first.",
  "tenant.metaRouting.target": "Pass to",
  "tenant.metaRouting.defaultTarget": "Meta's default app",
  "tenant.metaRouting.chooseTarget": "Choose an app",
  "tenant.metaRouting.confirmAction": "Send request",
  "tenant.metaRouting.claim.OWN": "WasalX controls this conversation.",
  "tenant.metaRouting.claim.STANDBY": "Another app controls this conversation.",
  "tenant.metaRouting.claim.IDLE": "No app is recorded as in control.",
  "tenant.metaRouting.claim.UNKNOWN": "It is not known which app is in control.",
  "tenant.metaRouting.claim.HELD": "Actions are on hold.",
  "tenant.metaRouting.claim.LEGACY_COMPATIBILITY": "The conversation works as before. Control has not been checked.",
  "tenant.metaRouting.claim.PRIMARY_DELIVERY": "WasalX can reply after a verified message, within the customer's reply window. It has no control over other apps.",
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
  "cost.statement.title": "Statements",
  "cost.statement.description":
    "Statements are separate from estimates and do not confirm payment.",
  "cost.statement.export": "Export statements",
  "cost.statement.empty": "No statements in this period.",
  "cost.statement.history": "Published statements, including replaced ones",
  "cost.statement.period": "Statement period",
  "cost.statement.amount": "Statement amount",
  "cost.statement.superseded": "Replaced",
  "cost.statement.current": "Current",
  "cost.statement.details": "Details",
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
  "cost.statement.closeDetails": "Close",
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
  "cost.statement.manage": "Statements",
  "cost.statement.failed":
    "Statements could not be loaded. Refresh to try again.",
  "cost.statement.invalidFile":
    "Choose a JSON file up to 512 KB for this account and period.",
  "cost.statement.transferDone": "File ready.",
  "cost.statement.transferUnknown":
    "The file could not be confirmed. Refresh to see its status before you try again.",
  "cost.statement.reload": "Refresh",
  "cost.statement.reserve": "Save statement",
  "cost.statement.descriptionFile": "Choose the statement file",
  "cost.statement.sourceSummary": "Total {amount} · {count} lines",
  "cost.statement.derivedHelp":
    "The amount comes from the accepted customer prices and published provider statements.",
  "cost.statement.retention": "How long to keep files",
  "cost.statement.retentionHelp":
    "Files cannot be kept longer than their records.",
  "cost.statement.retentionFile": "Choose the approved policy file",
  "cost.statement.retentionDays":
    "Files: {source} days · Records: {record} days",
  "cost.statement.approveRetention": "Save approved policy",
  "cost.statement.review": "Review statement",
  "cost.statement.original": "Choose the original file (PDF, CSV or JSON file)",
  "cost.statement.downloadOriginal": "Download original",
  "cost.statement.reviewFile": "Choose the completed review form",
  "cost.statement.reviewWorksheet": "Download review form",
  "cost.statement.reviewBound": "This form matches the statement.",
  "cost.statement.reviewStale":
    "This form is for another version. Download a new one.",
  "cost.statement.confirmReview":
    "I checked the original or accepted prices, the people it covers and every earlier change.",
  "cost.statement.recordReview": "Save review",
  "cost.statement.preview": "Preview",
  "cost.statement.unresolved": "Messages still unresolved: {count}",
  "cost.statement.publish": "Publish statement",
  "cost.statement.recovery": "Storage and privacy review",
  "cost.statement.recoveryHelp":
    "Use final storage evidence or a completed privacy review. A timeout or a deleted file is not proof. Save the decision, then retry the privacy request if there is one.",
  "cost.statement.recoveryFile": "Choose the completed decision form",
  "cost.statement.recoveryWorksheet": "Download decision form",
  "cost.statement.recordDisposition": "Save storage decision",
  "cost.statement.privacyReview": "Privacy review {count}",
  "cost.statement.recordPrivacyReview": "Save privacy decision",
  "cost.statement.state.SOURCE_PENDING": "Needs original",
  "cost.statement.state.SOURCE_READY": "To review",
  "cost.statement.state.REVIEWED": "Reviewed",
  "cost.statement.state.PUBLISHED": "Published",
  "cost.statement.state.REJECTED": "Rejected",
  "cost.statement.state.EXPIRED": "Expired",
  "cost.statement.sourceState.NONE": "Based on published statements",
  "cost.statement.sourceState.RESERVED": "Add the original file",
  "cost.statement.sourceState.UPLOADING": "Upload not confirmed yet",
  "cost.statement.sourceState.READY": "Original file checked",
  "cost.statement.sourceState.UNKNOWN": "Upload result unknown",
  "cost.statement.sourceState.PURGE_PENDING": "Original file being removed",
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
  "cost.manage.title": "Prices",
  "cost.manage.resolveFirst":
    "Check the earlier request before you start another change.",
  "cost.manage.saved": "Saved.",
  "cost.manage.uncertain":
    "We could not confirm the change. Check again before you change anything else.",
  "cost.manage.failed":
    "The change was not accepted. Refresh and check the latest version.",
  "cost.manage.invalidFile": "Choose a JSON file up to 64 KB for this account.",
  "cost.manage.reconcile": "Check again",
  "cost.manage.tariff": "New prices",
  "cost.manage.rateFile": "Choose the price file",
  "cost.manage.noFile": "No file selected",
  "cost.manage.selectedFile": "Selected file:",
  "cost.manage.preview": "Check every price",
  "cost.manage.category": "Message category",
  "cost.manage.marketTier": "Market and tier",
  "cost.manage.price": "Price",
  "cost.manage.replaces": "Replaces",
  "cost.manage.newPeriod": "Nothing, new period",
  "cost.manage.version": "Version {count}",
  "cost.manage.source": "File fingerprint",
  "cost.manage.saveDraft": "Save draft",
  "cost.manage.acceptance": "Terms the customer accepted",
  "cost.manage.acceptanceRequired": "Choose accepted terms",
  "cost.manage.acceptanceVersion": "Acceptance {count}",
  "cost.manage.activate": "Use these prices",
  "cost.manage.reassess": "Price messages again",
  "cost.manage.reassessPages": "Message pages",
  "cost.manage.reassessHelp":
    "Choose up to 100 messages. Nothing is sent again.",
  "cost.manage.selectorFile": "Choose new evidence (optional)",
  "cost.manage.message": "Message {count}",
  "cost.manage.reassessSelected": "Price {count} again",
  "cost.manage.clearSelector": "Remove the saved evidence from these messages",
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
  "cost.manage.reviewVersion": "Price details",
  "cost.title": "WhatsApp costs",
  "cost.description":
    "Estimates only, not a bill. Messages without a price are not in the totals. What you pay Meta directly is not owed to WasalX.",
  "cost.account": "Account",
  "cost.unattributed": "Not linked to an account",
  "cost.accountFallback": "Messaging account {count}",
  "cost.from": "From (UTC)",
  "cost.to": "Until (UTC, not included)",
  "cost.export": "Export",
  "cost.exporting": "Preparing export…",
  "cost.invalidPeriod": "Choose an ordered period of no more than 366 days.",
  "cost.failed": "Costs could not be loaded. Try a shorter period.",
  "cost.retry": "Try again",
  "cost.loading": "Loading costs…",
  "cost.partialPeriod": "Whole period needed",
  "cost.wholePeriod": "View whole rate period",
  "cost.tableCaption":
    "Cost of each message. Estimates can change when Meta sends more details.",
  "cost.when": "Time (UTC)",
  "cost.basis": "Type",
  "cost.state": "Status",
  "cost.amount": "Estimate",
  "cost.pending": "No price yet",
  "cost.empty": "No message costs in this period.",
  "cost.pages": "Cost pages",
  "cost.previous": "Previous",
  "cost.next": "Next",
  "cost.page": "Page {page} of {count}",
  "cost.purpose.UPSTREAM_REFERENCE": "Estimated cost at Meta",
  "cost.purpose.CUSTOMER_TARIFF": "Estimated cost at your WasalX rates",
  "cost.mode.LIVE": "Live traffic",
  "cost.mode.SIMULATED": "Simulated traffic",
  "cost.mode.UNKNOWN": "Traffic source unknown",
  "cost.rounding.LINE": "Rounded per message",
  "cost.rounding.PERIOD": "Rounded per period",
  "cost.state.UNATTRIBUTED": "Account not known",
  "cost.state.UNPRICED": "No price yet",
  "cost.state.ESTIMATED": "Estimate",
  "cost.state.CONFLICTED": "Details do not match",
  "cost.payer.UNVERIFIED": "Payer not confirmed",
  "cost.payer.APPROVED_SOLUTION_PARTNER": "Paid through WasalX",
  "cost.payer.UNKNOWN": "Payer unknown",
  "cost.reason.NO_UNIQUE_SUCCESS":
    "We could not tell which send attempt worked.",
  "cost.reason.MISSING_ADMISSION": "Send details are missing.",
  "cost.reason.REDACTED_EVIDENCE": "The details were removed.",
  "cost.reason.CONFLICTING_EVIDENCE": "The send records do not match.",
  "cost.reason.CONFLICTING_DELIVERY_TIME": "The delivery times do not match.",
  "cost.reason.CONFLICTING_PRICING": "Meta reported different prices.",
  "cost.reason.CUSTOMER_TARIFF_RATE": "Uses the rates you accepted.",
  "cost.reason.EVIDENCE_REDACTED": "The details were removed.",
  "cost.reason.CONFLICTING_SOURCE_CONTEXT":
    "Meta’s receipt does not match this message.",
  "cost.reason.MISSING_HISTORICAL_SOURCE_CONTEXT":
    "Details of this older message are not available.",
  "cost.reason.MISSING_RECEIPT_SOURCE_CONTEXT":
    "Meta’s receipt is missing details.",
  "cost.reason.MISSING_UPSTREAM_CURRENCY":
    "Meta’s billing currency is not known yet.",
  "cost.reason.UPSTREAM_CURRENCY_MISMATCH": "The rate is in another currency.",
  "cost.reason.MISSING_ACCEPTED_TERMS": "No accepted terms cover this message.",
  "cost.reason.MISSING_DELIVERY_TIME": "The delivery time is missing.",
  "cost.reason.MISSING_PRICING": "Meta has not reported a price.",
  "cost.reason.MISSING_RATE": "No approved rate matches.",
  "cost.reason.MISSING_SELECTOR_EVIDENCE":
    "The market or price tier is not known.",
  "cost.reason.MISSING_TARIFF": "No approved rates yet.",
  "cost.reason.NO_HISTORICAL_ASSESSMENT":
    "The account of this older message is not known.",
  "cost.reason.NOT_DELIVERED": "Delivery is not confirmed.",
  "cost.reason.PRICING_EVIDENCE_LIMIT": "Too many price records to check.",
  "cost.reason.PROVISIONAL_RATE": "Uses a temporary rate.",
  "cost.reason.REPORTED_FREE": "Meta says this message is free.",
  "cost.reason.SUPPORTED_PAID": "Waiting for the full rate.",
  "cost.reason.UNAVAILABLE_PRICING": "The price could not be read.",
  "cost.reason.UNKNOWN_EXECUTION_MODE":
    "We could not confirm where this message came from.",
  "cost.reason.UNSUPPORTED_PRICING": "This kind of price is not supported.",
  "tenant.team.errors.numberFormat":
    "WhatsApp numbers: enter each number in international format, starting with + and the country code.",
  "tenant.team.errors.numberDuplicate":
    "WhatsApp numbers: remove repeated numbers, including differently formatted copies.",
  "tenant.deliveries.windowClosedGuidance":
    "More than 24 hours passed since the customer wrote, so this was not sent. Send an approved template, or wait for the customer to write.",
  "tenant.deliveries.review.originalDelivery": "Open the message",
  "tenant.deliveries.stopRetry.title": "Stop trying",
  "tenant.deliveries.stopRetry.warning":
    "Stop for good? The message stays marked as not sent, and later messages can go ahead. We still do not know if it arrived.",
  "tenant.deliveries.stopRetry.pending": "Saving…",
  "tenant.deliveries.stopRetry.stopped": "Stopped trying",
  "tenant.navigation.reviews": "Messages to check",
  "tenant.navigation.primary": "Main navigation",
  "tenant.description.overview":
    "Live signals across WhatsApp connections, cases, and message delivery.",
  "tenant.description.connections":
    "Manage numbers, linked sessions, and connection health.",
  "tenant.description.groups":
    "Control which conversations create and update cases.",
  "tenant.description.rules": "Open cases from the references in messages.",
  "tenant.description.automation":
    "Set up bots, actions, handover to a person and what happens when something fails.",
  "tenant.description.plugins":
    "Configure reusable integrations and actions for every automation surface.",
  "tenant.description.routing":
    "Map customer identifiers to teams, owners, and escalation paths.",
  "tenant.description.cases":
    "See current and past links between group references and cases.",
  "tenant.description.deliveries":
    "Inspect every public reply and recover failed sends safely.",
  "tenant.description.team":
    "Manage workspace roles, invitations, and access state.",
  "tenant.description.billing": "The plan, usage, billing details and invoices.",
  "tenant.description.support":
    "Authorize short, audited platform-support sessions without exposing message content.",
  "tenant.description.audit":
    "A durable history of material user and system actions.",
  "tenant.description.settings":
    "Security, retention, identity, and workspace preferences.",
  "tenant.accessibility.skipToContent": "Skip to main content",
  "tenant.accessibility.scrollTable": "Scrollable data table",
  "tenant.accessibility.scrollTableCue": "Scroll sideways to see more columns",
  "tenant.loading.workspace": "Loading workspace…",
  "tenant.loading.section": "Loading this section…",
  "tenant.boundary.error.heading": "Workspace temporarily unavailable",
  "tenant.accessDenied.heading": "You cannot open this workspace",
  "tenant.accessDenied.description":
    "Ask a workspace owner for access, or sign in with another account.",
  "tenant.boundary.error.description":
    "The workspace did not load. Try again, or sign in again if this continues.",
  "tenant.session.expiredTitle": "You were signed out",
  "tenant.session.expiredBody": "Sign in to pick up where you left off.",
  "tenant.session.signIn": "Sign in again",
  "tenant.workspace.currentIsolated": "Current workspace",
  "tenant.workspace.plan": "{plan} workspace",
  "tenant.workspace.planManaged": "Managed",
  "tenant.workspace.planStandard": "Standard",
  "tenant.workspace.current": "Current",
  "tenant.workspace.loadFailed": "You cannot switch workspace right now.",
  "tenant.workspace.loadMore": "Load more workspaces",
  "tenant.workspace.moreLoaded": "More workspaces loaded.",
  "tenant.workspace.noneAdded": "No new workspaces on this page.",
  "tenant.workspace.moreFailed": "Couldn’t load more workspaces. Try again.",
  "tenant.workspace.verifyingAccess": "Verifying current workspace access…",
  "tenant.workspace.verificationFailed":
    "We could not check your access to this workspace, so its content stays hidden.",
  "tenant.workspace.switch": "Switch workspace",
  "tenant.profile.signOut": "Sign out",
  "tenant.role.tenant_owner": "Owner",
  "tenant.role.tenant_admin": "Administrator",
  "tenant.role.supervisor": "Supervisor",
  "tenant.role.agent": "Agent",
  "tenant.role.auditor": "Auditor",
  "tenant.theme.switchLight": "Switch to light theme",
  "tenant.theme.switchDark": "Switch to dark theme",
  "tenant.environment.previewReadOnly": "Sample workspace · read only",
  "tenant.environment.liveAttention": "Live workspace · attention",
  "tenant.environment.lastConfirmed": "Last confirmed information",
  "tenant.preview.title": "Read-only sample workspace",
  "tenant.preview.body":
    "You can look around. Nothing here is real and nothing can be changed.",
  "tenant.connections.connect": "Connect a number",
  "tenant.connections.messagingTitle": "WhatsApp numbers",
  "tenant.connections.search": "Search numbers",
  "tenant.connections.filterState": "Filter by status",
  "tenant.connections.allStates": "All",
  "tenant.connections.officialWhatsApp": "Official WhatsApp",
  "tenant.connections.linkedDevice": "WhatsApp on a phone",
  "tenant.connections.actionRequiredBody":
    "Ask an administrator to reconnect this number.",
  "tenant.connections.viewNamed": "{name}, open details",
  "tenant.connections.loadMore": "Load more numbers",
  "tenant.connections.loadingMore": "Loading more numbers…",
  "tenant.actions.openTeamAccess": "Open People",
  "tenant.actions.retrySameRequest": "Try again",
  "tenant.data.refreshFailed":
    "Could not refresh. You may see older information.",
  "tenant.notifications.dismiss": "Dismiss notification",
  "tenant.status.working": "Working",
  "tenant.status.needsAttention": "Needs attention",
  "tenant.status.actionRequired": "Action required",
  "tenant.status.delivered": "Delivered",
  "tenant.status.read": "Read",
  "tenant.status.connecting": "Connecting",
  "tenant.status.degraded": "Unstable",
  "tenant.status.retrying": "Retrying",
  "tenant.status.unknown": "Status unavailable",
  "tenant.status.outcomeUnknown": "Not confirmed",
  "tenant.status.suspended": "Suspended",
  "tenant.status.sent": "Sent",
  "tenant.status.revoked": "Revoked",
  "tenant.status.paused": "Paused",
  "tenant.status.completed": "Completed",
  "tenant.status.approved": "Approved",
  "tenant.status.resolved": "Closed",
  "tenant.status.accepted": "Accepted",
  "tenant.status.blocked": "Blocked",
  "tenant.status.expired": "Expired",
  "tenant.status.draft": "Draft",
  "tenant.status.inProgress": "In progress",
  "tenant.status.denied": "Denied",
  "tenant.status.discarded": "Discarded",
  "tenant.status.cancelled": "Cancelled",
  "tenant.status.released": "Released",
  "tenant.status.retired": "Earlier version",
  "tenant.status.open": "Open",
  "tenant.status.added": "Added",
  "tenant.status.changed": "Changed",
  "tenant.status.removed": "Removed",
  "tenant.status.unchanged": "Unchanged",
  "tenant.time.never": "Never",
  "tenant.time.invalid": "Date not available",
  "tenant.deliveries.retryScheduled": "Trying to send it again.",
  "tenant.deliveries.automaticRetry":
    "WasalX will try again by itself when it is safe to send.",
  "tenant.groups.activated": "Group turned on.",
  "tenant.groups.paused": "Group turned off.",
  "tenant.groups.saved": "Group saved.",
  "tenant.group.connectionUnavailable": "Number not available",
  "tenant.group.destinationConfigured": "Team chosen",
  "tenant.group.destinationNotConfigured": "Not chosen",
  "tenant.rules.updated": "Rules updated.",
  "tenant.errors.connectionReview":
    "An administrator must check this number before it can continue.",
  "tenant.errors.operationUnavailable":
    "This did not work. Check the latest state and try again.",
  "tenant.errors.deliveryReview":
    "Check what happened before you send it again.",
  "tenant.errors.routingCatalogUnavailable":
    "Teams and hours cannot be loaded right now. Your choice has not changed.",
  "tenant.errors.privacyReview":
    "This privacy request needs review before it can continue.",
  "tenant.settings.loading": "Loading settings",
  "tenant.settings.sections.label": "Settings sections",
  "tenant.settings.sections.general": "General",
  "tenant.settings.sections.groupHistory": "Group history",
  "tenant.settings.sections.identity": "Company sign-in",
  "tenant.settings.sections.security": "Sign-in",
  "tenant.settings.sections.privacy": "Privacy",
  "tenant.settings.sections.mailboxes": "Email",
  "tenant.settings.groupHistory.enableTitle": "Groups can keep history",
  "tenant.settings.groupHistory.errors.load":
    "Group history could not be loaded.",
  "tenant.settings.groupHistory.errors.save":
    "Group history could not be saved.",
  "tenant.settings.groupHistory.loading": "Loading group history…",
  "tenant.settings.groupHistory.noBackfillBody":
    "Older messages are not added when history is turned on.",
  "tenant.settings.groupHistory.retention": "Keep for (days)",
  "tenant.settings.groupHistory.retentionHelp":
    "A group can have its own time.",
  "tenant.settings.groupHistory.saved": "Group history saved.",
  "tenant.settings.groupHistory.title": "Group history",
  "tenant.settings.groupHistory.unavailable":
    "Group history is unavailable",
  "tenant.settings.groupHistory.visibility": "Who can see it",
  "tenant.settings.heading.general": "Workspace profile",
  "tenant.settings.heading.identity": "Identity policy",
  "tenant.settings.heading.security": "Session security",
  "tenant.settings.readOnly.title": "Only the owner can change this",
  "tenant.settings.general.name": "Name",
  "tenant.settings.general.slug": "Short name",
  "tenant.settings.general.slugHelp": "Lowercase letters, numbers and hyphens. No link depends on it.",
  "tenant.settings.general.contactEmail": "Contact email",
  "tenant.settings.general.contactEmailHelp": "Everyone in the workspace sees it on their account page, to know who to ask.",
  "tenant.settings.general.locale": "Language",
  "tenant.settings.general.localeHelp": "For people who have not chosen a language. Applies the next time they sign in.",
  "tenant.settings.general.timeZone": "Time zone",
  "tenant.settings.general.timeZoneHelp": "Dates, times and reports use this time zone for everyone, and so does the help desk. With Same as device, reports and the help desk keep the zone they have.",
  "tenant.settings.general.timeZonePending":
    "The help desk has not switched to the new time zone yet. Reports use the previous one until it does.",
  "tenant.settings.general.logo":
    "Logo",
  "tenant.settings.general.logoHelp":
    "A PNG, JPEG or WebP picture. It shows beside the workspace name and saves as soon as you choose it.",
  "tenant.settings.general.logoChoose":
    "Choose picture",
  "tenant.settings.general.logoReplace":
    "Change",
  "tenant.settings.general.logoRemove":
    "Remove",
  "tenant.settings.general.logoSaved":
    "Logo saved.",
  "tenant.settings.general.logoRemoved":
    "Logo removed.",
  "tenant.settings.general.logoInvalid":
    "This picture can’t be used. Choose a PNG, JPEG or WebP under 10 MB.",
  "tenant.settings.general.followBrowser": "Same as device",
  "tenant.settings.general.accent": "Color",
  "tenant.settings.general.theme": "Appearance",
  "tenant.settings.general.themeSystem": "Same as device",
  "tenant.settings.general.themeDark": "Dark",
  "tenant.settings.general.themeLight": "Light",
  "tenant.settings.general.disclosureTitle": "Group notice",
  "tenant.settings.general.disclosureBody":
    "Says that messages may become cases. Sent once per group, with a case confirmation.",
  "tenant.settings.general.disclosureToggle": "Tell group members",
  "tenant.settings.general.disclosureMessage": "Message",
  "tenant.settings.general.disclosureHelp":
    "{count} / {max} · If you change the text, each group gets the new one once, with its next case confirmation. Turning a group on does not send it.",
  "companySignIn.unavailable":
    "Company sign-in is not set up on this installation yet. Ask WasalX support to turn it on.",
  "companySignIn.ready": "Ready",
  "companySignIn.needsDomain": "Needs a domain",
  "companySignIn.clientId": "Client ID",
  "companySignIn.clientSecret": "Client secret",
  "companySignIn.secretSaved": "Saved. Enter a new one to replace it.",
  "companySignIn.callback": "Callback address for your provider",
  "companySignIn.copy": "Copy",
  "companySignIn.copied": "Copied.",
  "companySignIn.copyFailed": "Copying failed. Select the text instead.",
  "companySignIn.saved": "Company sign-in saved.",
  "companySignIn.remove": "Remove company sign-in",
  "companySignIn.removeConfirm": "Remove it",
  "companySignIn.keep": "Keep it",
  "companySignIn.removeDetail":
    "People go back to their WasalX sign-in. Anyone who joined with a company account needs to reset their password first.",
  "companySignIn.domainsHelp":
    "Only people with an address at a verified domain can use company sign-in. Add the DNS record to prove the domain is yours.",
  "companySignIn.verified": "Verified",
  "companySignIn.waiting": "Waiting for DNS",
  "companySignIn.check": "Check",
  "companySignIn.checkDomain": "Check {domain}",
  "companySignIn.removeShort": "Remove",
  "companySignIn.removeDomain": "Remove {domain}",
  "companySignIn.domainVerified": "Domain verified.",
  "companySignIn.recordName": "TXT record name",
  "companySignIn.recordValue": "TXT record value",
  "companySignIn.addDomain": "Add a domain",
  "companySignIn.domainPlaceholder": "example.com",
  "companySignIn.add": "Add",
  "companySignIn.test": "Try it yourself",
  "companySignIn.testHelp":
    "You sign in through your company, enter your authenticator code, and come back here.",
  "companySignIn.testNeedsDomain": "Verify a domain first.",
  "companySignIn.testPassed": "You are signed in through your company now.",
  "companySignIn.testAction": "Try company sign-in",
  "companySignIn.works": "It works",
  "companySignIn.require": "Require it for company addresses",
  "companySignIn.requireHelp":
    "People at your verified domains can no longer use a WasalX password here. Owners still can, in case your provider stops working.",
  "companySignIn.requireNeedsTest":
    "Try company sign-in yourself first, so nobody is locked out.",
  "companySignIn.error.address":
    "We could not read the sign-in settings at this address. Use the HTTPS address your provider calls the issuer. It must belong to your company alone.",
  "companySignIn.error.secret": "Enter the client secret.",
  "companySignIn.error.fields":
    "Enter a name, a client ID and a client secret.",
  "companySignIn.error.notTested":
    "Sign in through your company once before you require it.",
  "companySignIn.error.domain": "Enter a domain such as example.com.",
  "companySignIn.error.domainLimit": "You can add up to 20 domains.",
  "companySignIn.error.notProved":
    "The DNS record is not visible yet. New records can take up to an hour.",
  "companySignIn.error.domainTaken":
    "Another workspace already uses this domain.",
  "companySignIn.error.reauthenticate":
    "Confirm it is you, then make the change again.",
  "tenant.settings.identity.provider": "Provider",
  "tenant.settings.identity.providerPlaceholder": "e.g. Microsoft Entra ID",
  "tenant.settings.identity.issuer": "Address",
  "tenant.settings.identity.issuerPlaceholder": "https://identity.example.com",
  "tenant.settings.identity.domains": "Email domains",
  "tenant.settings.security.mfaRoles": "Required for",
  "tenant.settings.security.sessionTimeout":
    "Sign out after",
  "tenant.settings.security.reauthTimeout":
    "Ask again before risky changes",
  "tenant.settings.security.supportApprovalTitle":
    "Support access needs your approval",
  "tenant.settings.validation.name":
    "The name needs at least two characters.",
  "tenant.settings.validation.slug":
    "The address can use lowercase letters, numbers and single hyphens.",
  "tenant.settings.validation.contactEmail": "Enter a valid contact email or leave it empty.",
  "tenant.settings.validation.accent": "Choose a color.",
  "tenant.settings.validation.disclosure":
    "Write the group notice.",
  "tenant.settings.validation.ownerMfa":
    "Two-step sign-in stays on for owners.",
  "tenant.settings.validation.session":
    "Sign-out time must be between 15 minutes and 24 hours.",
  "tenant.settings.validation.reauth":
    "The time to ask again must be between 5 and 120 minutes.",
  "tenant.settings.notice.saved":
    "Saved",
  "tenant.settings.confirmLeave":
    "You have unsaved changes. Leave this page and discard them?",
  "tenant.settings.errors.load": "Settings could not be loaded.",
  "tenant.settings.errors.save": "Settings could not be saved.",
  "tenant.settings.errors.unavailable": "Settings unavailable",
  "tenant.settings.errors.empty": "No settings were returned. Try again.",
  "tenant.settings.actions.tryAgain": "Try again",
  "tenant.settings.actions.reload": "Load the latest",
  "tenant.settings.actions.discard": "Discard",
  "tenant.settings.actions.saving": "Saving…",
  "tenant.settings.actions.save": "Save",
  "tenant.team.loading": "Loading people",
  "tenant.team.readOnly": "Read only",
  "tenant.team.ownerOnly": "Owner only",
  "tenant.team.you": "you",
  "tenant.team.optional": "(optional)",
  "tenant.team.search.placeholder": "Name, email or role",
  "tenant.team.search.count": "{visible} of {total}",
  "tenant.team.search.clear": "Clear search",
  "tenant.team.columns.member": "Person",
  "tenant.team.columns.role": "Role",
  "tenant.team.columns.access": "Access",
  "tenant.team.columns.changed": "Changed",
  "tenant.team.columns.actions": "Actions",
  "tenant.team.invitations.deliveryInProgress":
    "Delivery is in progress. Wait for it to finish before changing this invitation.",
  "tenant.team.invitations.expires": "Expires",
  "tenant.team.invitations.restrictedBody": "Owners and administrators see and manage invitations.",
  "tenant.team.invitations.partialTeams": "Some selected teams were unavailable. Restore them in the help desk to retry access. Missing team IDs: {teams}",
  "tenant.team.notice.resent": "A new invitation to {email} is on its way.",
  "tenant.team.notice.revoked": "The invitation for {email} was cancelled.",
  "tenant.team.notice.scheduled":
    "Invitation saved. It shows as sent when the email goes out.",
  "tenant.team.notice.updated": "Access for {name} was updated.",
  "tenant.team.notice.removed": "{name} was removed from the workspace.",
  "tenant.team.errors.load": "People could not be loaded.",
  "tenant.team.errors.unavailable": "People are not available",
  "tenant.team.errors.empty": "No people were returned. Try again.",
  "tenant.team.errors.resend": "The invitation could not be sent again.",
  "tenant.team.errors.revoke": "The invitation could not be cancelled.",
  "tenant.team.errors.delivery":
    "An administrator must check this invitation email.",
  "tenant.team.errors.deliveryUnknown":
    "The email may have arrived. Check with the person before you send it again.",
  "tenant.team.errors.schedule": "The invitation could not be sent.",
  "tenant.team.errors.email": "The invitation was not sent. Check the email and try again.",
  "tenant.team.errors.displayName": "The invitation was not sent. Check the name and try again.",
  "tenant.team.errors.role": "The invitation was not sent. Check the role and try again.",
  "tenant.team.errors.update": "The person could not be updated.",
  "tenant.team.errors.remove": "The person could not be removed.",
  "tenant.team.actions.tryAgain": "Try again",
  "tenant.team.actions.reload": "Reload",
  "tenant.team.actions.invite": "Invite",
  "tenant.team.actions.manage": "Manage",
  "tenant.team.actions.scheduling": "Sending…",
  "tenant.team.actions.resend": "Send again",
  "tenant.team.actions.reviewResend": "Send again…",
  "tenant.team.actions.sending": "Sending…",
  "tenant.team.actions.verifiedResend": "I checked, send again",
  "tenant.team.actions.revoking": "Cancelling…",
  "tenant.team.actions.revoke": "Cancel invitation",
  "tenant.team.resendConfirmation.title": "Check before you send again",
  "tenant.team.resendConfirmation.body":
    "The first email may have arrived. Ask the person to look for it, so they do not get two.",
  "tenant.team.resendConfirmation.type": "After checking, type",
  "tenant.team.resendConfirmation.label": "Confirmation phrase",
  "tenant.team.resendConfirmation.token": "RESEND",
  "tenant.team.actions.cancel": "Cancel",
  "tenant.team.actions.saving": "Saving…",
  "tenant.team.invite.title": "Invite someone",
  "tenant.team.invite.close": "Close invitation",
  "tenant.team.invite.email": "Email",
  "tenant.team.invite.emailPlaceholder": "name@example.com",
  "tenant.team.invite.name": "Name",
  "tenant.team.invite.role": "Role",
  "tenant.team.invite.expiry": "Expires in days",
  "tenant.team.invite.fieldErrors.emailRequired": "Enter an email address.",
  "tenant.team.invite.fieldErrors.emailFormat":
    "Enter a full email address, like name@example.com.",
  "tenant.team.invite.fieldErrors.nameControl":
    "Remove tabs and line breaks from the name.",
  "tenant.team.invite.fieldErrors.expiryRange":
    "Enter a whole number of days from {min} to {max}.",
  "tenant.team.invite.send": "Send invitation",
  "tenant.team.member.removeTitle": "Remove this person?",
  "tenant.team.member.removeBody": "They lose access to this workspace now. Their sign-in and the audit history stay.",
  "tenant.team.member.keep": "Keep access",
  "tenant.team.member.removing": "Removing…",
  "tenant.team.member.removeAccess": "Remove now",
  "tenant.rules.teamPolicy": "Also read messages from your team",
  "tenant.group.configuration.blockers.designatedBot":
    "Another bot answers in this group. Turn it off there first.",
  "tenant.rules.tester.sender": "Sent by",
  "tenant.rules.tester.sender.customer": "Customer",
  "tenant.rules.tester.sender.team": "Someone in your team",
  "tenant.rules.tester.sender.unknown": "Someone unknown",
  "tenant.rules.teamPolicy.include": "Read team messages",
  "tenant.rules.teamPolicy.exclude": "Skip team messages",
  "tenant.team.member.whatsapp": "WhatsApp numbers (optional)",
  "tenant.team.member.whatsappHelp":
    "One number on each line with the country code, for example +12025550102. Messages from these numbers count as messages from your team.",
  "tenant.team.member.stateActive": "Active",
  "tenant.team.member.stateSuspended": "Suspended",
  "tenant.team.member.remove": "Remove from workspace",
  "tenant.team.member.save": "Save",
  "tenant.setup.defaultName": "Main line",
  "tenant.setup.ariaLabel": "Connect a WhatsApp number",
  "tenant.setup.eyebrow": "Step {step} of {total}",
  "tenant.setup.steps.metaTitle": "Connect official WhatsApp",
  "tenant.setup.steps.reviewTitle": "Check before you start",
  "tenant.setup.steps.startedTitle": "Setup started",
  "tenant.setup.providers.linkedTitle": "In WhatsApp groups",
  "tenant.setup.providers.linkedBody": "Link your phone",
  "tenant.setup.providers.metaTitle": "One-to-one with customers",
  "tenant.setup.providers.metaBody": "Official WhatsApp",
  "tenant.setup.name.label": "Name",
  "tenant.setup.name.placeholder": "e.g. Main line",
  "tenant.setup.name.help":
    "Up to {max} characters, without tabs or line breaks.",
  "tenant.setup.review.linkedTitle": "WhatsApp on a phone",
  "tenant.setup.review.metaTitle": "Official WhatsApp",
  "tenant.setup.review.linkedBody":
    "Use a number kept for work, do not send bulk messages, and keep the phone on and online during setup. This is not the official WhatsApp service.",
  "tenant.setup.review.metaBody":
    "WasalX checks the number with Meta before private chats start. Official groups need a separate check.",
  "tenant.setup.review.accept": "I understand and agree.",
  "tenant.setup.review.metaGroupsAccept":
    "Optional: use official groups. I accept Meta’s rules, joining by invitation only and the limit of 8 people.",
  "tenant.connection.officialGroups.consentRequired":
    "Official groups are off. To use them, accept the group rules below and choose Refresh groups. Private chats do not need this.",
  "tenant.setup.meta.phoneId": "Phone-number ID",
  "tenant.setup.meta.phoneIdPlaceholder": "Meta phone-number ID",
  "tenant.setup.meta.wabaId": "WhatsApp Business Account ID",
  "tenant.setup.meta.wabaIdPlaceholder": "WABA ID",
  "tenant.setup.meta.token": "System-user access token",
  "tenant.setup.meta.tokenPlaceholder": "Paste the token",
  "tenant.setup.meta.tokenHelp":
    "Kept in a secure store, not in this browser or our database, and never shown again. This field clears after each try.",
  "tenant.setup.ready.metaAccepted": "WasalX is checking the number with Meta.",
  "tenant.setup.errors.request":
    "We could not confirm that the number was added.",
  "tenant.setup.errors.title": "Setup is not confirmed",
  "tenant.setup.errors.retry":
    "You can try again safely. The number will not be added twice.",
  "tenant.setup.errors.reenterToken":
    "Enter the token again. It was cleared after the attempt.",
  "tenant.setup.fieldErrors.nameRequired": "Enter a name.",
  "tenant.setup.fieldErrors.nameInvalid":
    "Enter a name of up to {max} characters.",
  "tenant.setup.fieldErrors.nameTooLong":
    "Shorten the name to {max} characters or fewer.",
  "tenant.setup.fieldErrors.nameControl":
    "Remove tabs and line breaks from the name.",
  "tenant.setup.fieldErrors.acceptRequired": "Agree to continue.",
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
  "tenant.setup.actions.back": "Back",
  "tenant.setup.actions.creating": "Creating…",
  "tenant.setup.actions.start": "Start setup",
  "tenant.setup.actions.view": "Open number",
  "tenant.privacy.action.cancel": "Cancel",
  "tenant.privacy.action.close": "Close",
  "tenant.privacy.action.createHold": "Add",
  "tenant.privacy.action.creating": "Adding…",
  "tenant.privacy.action.discard": "Discard",
  "tenant.privacy.action.download": "Download",
  "tenant.privacy.action.keepHold": "Keep protected",
  "tenant.privacy.action.openExport": "Open the file",
  "tenant.privacy.action.permanentDelete": "Delete permanently",
  "tenant.privacy.action.reauthenticate": "Sign in again",
  "tenant.privacy.action.release": "Release",
  "tenant.privacy.action.releaseHold": "Release",
  "tenant.privacy.action.releasing": "Releasing…",
  "tenant.privacy.action.reload": "Load the latest",
  "tenant.privacy.action.requestCorrection": "Request correction",
  "tenant.privacy.action.requestDeletion": "Delete someone’s data",
  "tenant.privacy.action.requestExport": "Export someone’s data",
  "tenant.privacy.action.retry": "Try again",
  "tenant.privacy.action.retryRequest": "Try again",
  "tenant.privacy.action.savePolicy": "Save",
  "tenant.privacy.action.scheduling": "Scheduling…",
  "tenant.privacy.action.submitting": "Submitting…",
  "tenant.privacy.common.characterCount": "{count} / {max}",
  "tenant.privacy.common.exactScope": "Exact value",
  "tenant.privacy.common.restricted": "Hidden",
  "tenant.privacy.common.tryAgain": "Try again",
  "tenant.privacy.common.unavailable": "Unavailable",
  "tenant.privacy.demo.body":
    "This is a sample workspace, so privacy requests do not run here.",
  "tenant.privacy.demo.content": "Content",
  "tenant.privacy.demo.destructive": "Destructive actions",
  "tenant.privacy.demo.destructiveBody":
    "You sign in again and confirm each one.",
  "tenant.privacy.demo.hidden": "Hidden by default",
  "tenant.privacy.demo.hiddenBody": "No messages or files are shown here.",
  "tenant.privacy.demo.liveOnly": "Live workspace only",
  "tenant.privacy.demo.liveOnlyBody": "Each workspace has its own settings.",
  "tenant.privacy.demo.noOperations": "No privacy requests",
  "tenant.privacy.demo.noOperationsBody":
    "This is a sample with no real records. Open a real workspace to keep, export or delete data.",
  "tenant.privacy.demo.readOnly": "Sample workspace · read only",
  "tenant.privacy.demo.title": "Privacy",
  "tenant.privacy.extension.action": "Extend deadline",
  "tenant.privacy.extension.deadline": "Deadline",
  "tenant.privacy.extension.current": "Due {date}. Add {min} to {max} days.",
  "tenant.privacy.extension.days": "Additional days",
  "tenant.privacy.extension.help": "Visible to owners and administrators. Omit personal details.",
  "tenant.privacy.extension.invalid": "Enter a reason of {min} to {max} characters without control characters.",
  "tenant.privacy.extension.previous": "Previous deadline",
  "tenant.privacy.extension.next": "New deadline",
  "tenant.privacy.extension.recorded": "Extended on",
  "tenant.privacy.extension.history": "Deadline history",
  "tenant.privacy.extension.saved": "Deadline extended.",
  "tenant.privacy.extension.changed": "Check the current deadline and request status before trying again.",
  "tenant.privacy.extension.unknown": "Could not confirm the extension. Retry with the same details or reopen the request to check its deadline.",
  "tenant.privacy.detail.attempts": "Attempts",
  "tenant.privacy.detail.closeAria": "Close",
  "tenant.privacy.detail.loading": "Loading request detail",
  "tenant.privacy.detail.noSummary":
    "Nothing to show yet.",
  "tenant.privacy.detail.scopeValue": "Value",
  "tenant.privacy.detail.stage": "Current step",
  "tenant.privacy.detail.state": "State",
  "tenant.privacy.detail.summary": "What was included",
  "tenant.privacy.detail.title": "Data request",
  "tenant.privacy.detail.type": "Type",
  "tenant.privacy.detail.unavailable": "Request detail unavailable",
  "tenant.privacy.detail.notFoundTitle": "This privacy request was not found",
  "tenant.privacy.detail.notFoundBody":
    "It may have been removed, or it may belong to another workspace.",
  "tenant.privacy.detail.back": "Back to privacy requests",
  "tenant.privacy.download.body":
    "The link works for {seconds} seconds. The file itself is deleted later, by your privacy settings.",
  "tenant.privacy.download.previewVerified": "Sample link verified",
  "tenant.privacy.download.title": "Your file is ready",
  "tenant.privacy.error.holdBlocksDeletion":
    "This data is protected from deletion. Release it under Never delete, then try again.",
  "tenant.privacy.error.invalidDownload":
    "The file could not be opened safely.",
  "tenant.privacy.error.load": "Privacy settings could not be loaded.",
  "tenant.privacy.error.loadDetail": "Request detail could not be loaded.",
  "tenant.privacy.error.missingPolicy":
    "The privacy settings came back empty. Try again.",
  "tenant.privacy.error.prepareDownload":
    "The export link could not be prepared.",
  "tenant.privacy.error.releaseHold": "The data could not be released.",
  "tenant.privacy.error.retryRequest":
    "The privacy request could not be retried.",
  "tenant.privacy.error.savePolicy": "The settings could not be saved.",
  "tenant.privacy.error.unavailable": "Privacy settings unavailable",
  "tenant.privacy.holdDialog.closeAria": "Close",
  "tenant.privacy.holdDialog.expiryHelp": "Leave empty to keep it until someone releases it.",
  "tenant.privacy.holdDialog.optionalExpiry": "Until (optional)",
  "tenant.privacy.holdDialog.protectedScope": "Which data",
  "tenant.privacy.holdDialog.expiryInvalid": "Choose a full date from {date}, or leave this empty.",
  "tenant.privacy.holdDialog.reasonInvalid": "Enter a reason of at least {min} characters.",
  "tenant.privacy.holdDialog.scopeHelp":
    "Auditors see only that a protected value exists.",
  "tenant.privacy.holdDialog.title": "Protect data from deletion",
  "tenant.privacy.holds.emptyTitle": "Nothing is protected from deletion",
  "tenant.privacy.holds.noExpiry": "until released",
  "tenant.privacy.holds.title": "Never delete",
  "tenant.privacy.loading": "Loading privacy settings",
  "tenant.rules.sample.default":
    "Hello, requests ١٢٣٤٥٦٧٨٩٠ and ABC7654321 need attention.",
  "tenant.rules.sample.investigate": "Can you check {example}?",
  "tenant.rules.activeSet": "Rules in use",
  "tenant.rules.noActiveSet": "No rules in use",
  "tenant.rules.noActiveSetBody":
    "Create and publish a rule, then choose it in a group's settings.",
  "tenant.rules.new": "New rule",
  "tenant.rules.versionShort": "v",
  "tenant.rules.compareVersions": "Compare versions",
  "tenant.rules.tester.title": "Try a message",
  "tenant.rules.tester.sampleLabel": "Message",
  "tenant.rules.tester.groupLabel": "In group",
  "tenant.rules.tester.defaultGroup": "Default group",
  "tenant.rules.tester.groupOptionDetailed":
    "{name} · {connection} · {members} members",
  "tenant.rules.tester.groupOptionDetailedUnknown":
    "{name} · {connection} · members not known",
  "tenant.rules.tester.unknownConnection": "Number not available",
  "tenant.rules.tester.loadMoreGroups": "Load more groups",
  "tenant.rules.tester.loadingGroups": "Loading groups…",
  "tenant.rules.tester.groupLoadFailed": "More groups could not be loaded.",
  "tenant.rules.tester.groupLimit":
    "This group takes up to {limit} different references in one message.",
  "tenant.rules.tester.limitExceeded":
    "A person would check this message, because it has more than {limit} references.",
  "tenant.rules.tester.warning.OVERLAPPING_RULES":
    "More than one rule finds the same reference.",
  "tenant.rules.tester.warning.BROAD_MATCH":
    "This rule may find too much. Try messages that should not match.",
  "tenant.rules.tester.warning.TEAM_SENDER_EXCLUDED":
    "This rule skips messages from your team and from people it does not know.",
  "tenant.rules.tester.warning.MATCH_LIMIT_REACHED":
    "The rule found too many matches. Make it more exact.",
  "tenant.rules.tester.digitHelp": "Arabic and English digits both work.",
  "tenant.rules.tester.references.zero": "No references found",
  "tenant.rules.tester.references.one": "{count} reference found",
  "tenant.rules.tester.references.many": "{count} references found",
  "tenant.rules.tester.supportCases.zero": "No case is opened or updated",
  "tenant.rules.tester.supportCases.one": "Opens or updates {count} case",
  "tenant.rules.tester.supportCases.many": "Opens or updates {count} cases",
  "tenant.rules.normalizedInput": "What was read",
  "tenant.rules.matcher.exact_length": "A number",
  "tenant.rules.matcher.prefix_length": "Letters, then a number",
  "tenant.rules.matcher.starts_with": "A message that starts with",
  "tenant.rules.matcher.contains": "A message that contains",
  "tenant.rules.matcher.advanced": "Your own pattern",
  "tenant.rules.state": "State",
  "tenant.rules.state.draft": "Draft",
  "tenant.rules.state.active": "In use",
  "tenant.rules.state.retired": "Earlier version",
  "tenant.rules.expression": "Pattern",
  "tenant.rules.condition": "Condition",
  "tenant.rules.inspector.notConfigured": "Not set",
  "tenant.rules.advancedDetails": "Show pattern",
  "tenant.rules.governance.title": "Compare or restore versions",
  "tenant.rules.governance.close": "Close versions",
  "tenant.rules.governance.loading": "Loading versions…",
  "tenant.rules.governance.history": "Version history",
  "tenant.rules.governance.loadOlder": "Load older versions",
  "tenant.rules.governance.loadingOlder": "Loading older versions…",
  "tenant.rules.ruleCount.zero": "{count} rules",
  "tenant.rules.ruleCount.one": "{count} rule",
  "tenant.rules.ruleCount.two": "{count} rules",
  "tenant.rules.ruleCount.few": "{count} rules",
  "tenant.rules.ruleCount.many": "{count} rules",
  "tenant.rules.ruleCount.other": "{count} rules",
  "tenant.rules.revision": "update",
  "tenant.rules.comparison.title": "Version comparison",
  "tenant.rules.comparison.from": "From",
  "tenant.rules.comparison.to": "To",
  "tenant.rules.comparison.added": "Added",
  "tenant.rules.comparison.removed": "Removed",
  "tenant.rules.comparison.changed": "Changed",
  "tenant.rules.comparison.unchanged": "Unchanged",
  "tenant.rules.comparison.changedFields": "What changed in {name}",
  "tenant.rules.comparison.noMaterialChanges": "Nothing changed",
  "tenant.rules.comparison.selectTwo": "Select two versions",
  "tenant.rules.comparison.readOnly": "Comparing changes nothing.",
  "tenant.rules.change.added": "Added",
  "tenant.rules.change.removed": "Removed",
  "tenant.rules.change.changed": "Changed",
  "tenant.rules.change.unchanged": "Unchanged",
  "tenant.rules.operation.activateTitle": "Publish version {version}?",
  "tenant.rules.operation.restoreTitle": "Restore version {version}?",
  "tenant.rules.operation.activateBody":
    "Every group that uses these rules changes to this version.",
  "tenant.rules.operation.restoreBody":
    "It is copied into a new version and published. The old one stays in the list.",
  "tenant.rules.operation.confirmationLabel": "Confirmation phrase",
  "tenant.rules.operation.typeRollback": "Type",
  "tenant.rules.operation.rollbackConfirmation": "ROLLBACK",
  "tenant.rules.operation.typeRollbackSuffix": "to restore this version.",
  "tenant.rules.readiness.passed": "Ready to publish",
  "tenant.rules.readiness.blocked": "Cannot be published yet",
  "tenant.rules.readiness.enabledRules": "rules on",
  "tenant.rules.readiness.examplesChecked": "examples checked",
  "tenant.rules.readiness.checking": "Checking…",
  "tenant.rules.readiness.issue.noEnabledRules": "Turn on at least one rule.",
  "tenant.rules.readiness.issue.duplicateMatcher":
    "Two rules look for the same thing. Change one or turn it off.",
  "tenant.rules.readiness.issue.noSavedExamples":
    "Try a message with this rule first.",
  "tenant.rules.readiness.issue.invalidSavedExample":
    "A saved example could not be checked. Look at it and save it again.",
  "tenant.rules.readiness.issue.savedExampleMismatch":
    "A saved example no longer finds the same references. Change the rule or the example.",
  "tenant.rules.readiness.issue.overlappingRules":
    "More than one rule finds the same example. Make the rules different.",
  "tenant.rules.readiness.issue.broadMatch":
    "A rule may find too much. Check it before you publish.",
  "tenant.rules.readiness.issue.matchLimitReached":
    "An example has too many matches. Make the rules more exact.",
  "tenant.rules.readiness.issue.unknown":
    "Something needs a check. Refresh or edit the rules.",
  "tenant.rules.empty.title": "No rules yet",
  "tenant.rules.empty.body": "Create a rule to open cases from group messages.",
  "tenant.rules.notice.activated": "Version {version} published.",
  "tenant.rules.notice.cloned": "Draft created.",
  "tenant.rules.actions.clone": "New draft",
  "tenant.rules.notice.restored":
    "Restored and published as version {version}.",
  "tenant.rules.errors.test": "The message could not be tried.",
  "tenant.rules.errors.versionsLoad": "The versions could not be loaded.",
  "tenant.rules.errors.compare": "The versions could not be compared.",
  "tenant.rules.errors.readiness":
    "We could not check if this can be published.",
  "tenant.rules.errors.operation": "We could not confirm this change.",
  "tenant.rules.errors.noReference":
    "Nothing was found in this message. Change the rule or the message.",
  "tenant.rules.errors.safeTest": "The message could not be tried.",
  "tenant.rules.errors.testBeforeSave":
    "Try the current rule on a message before you publish.",
  "tenant.rules.errors.save": "The rule could not be saved.",
  "tenant.rules.errors.actions": "Available actions could not be loaded.",
  "tenant.rules.command.title": "Command",
  "tenant.rules.command.enable": "Run an action and reply in the group",
  "tenant.rules.command.enableBody":
    "Messages that start with this command open or update a case, run the action, and get a reply in the group.",
  "tenant.rules.command.action": "Action",
  "tenant.rules.command.selectAction": "Choose an action",
  "tenant.rules.command.noActions":
    "No action can be used here yet. Create one first.",
  "tenant.rules.command.input": "Send to the action",
  "tenant.rules.command.inputKey": "Field name",
  "tenant.rules.command.inputValue": "Value",
  "tenant.rules.command.inputValueExample": "{{message.argument}}",
  "tenant.rules.command.remove": "Remove",
  "tenant.rules.command.addInput": "+ Add value",
  "tenant.rules.command.successReply": "Reply if it works",
  "tenant.rules.command.successDefault": "Done. Case {{ticket.number}}.",
  "tenant.rules.command.failureReply": "Reply if it fails",
  "tenant.rules.command.failureDefault": "This did not work. {{action.error}}",
  "tenant.rules.command.variables":
    "You can use {{message.text}}, {{message.argument}}, {{match.value}}, {{ticket.id}}, {{ticket.number}}, the values from the action, and {{action.error}} if it fails.",
  "tenant.rules.modal.sampleDefault": "Request ١٢٣٤٥٦٧٨٩٠ needs attention",
  "tenant.rules.modal.creationValidation": "Check of the new rule",
  "tenant.rules.modal.name": "Name",
  "tenant.rules.modal.namePlaceholder": "For example, request number",
  "tenant.rules.modal.matcherType": "Look for",
  "tenant.rules.modal.prefix": "Letters",
  "tenant.rules.modal.prefixPlaceholder": "ABC",
  "tenant.rules.modal.digitLength": "Digits",
  "tenant.rules.modal.safeExpression": "Pattern",
  "tenant.rules.modal.literalPattern": "Text",
  "tenant.rules.modal.advancedPlaceholder": "[A-Z]{3}[0-9]{7}",
  "tenant.rules.modal.literalPlaceholder": "VIP-",
  "tenant.rules.modal.advancedHelp":
    "Some kinds of pattern are not accepted. If yours is refused, make it simpler.",
  "tenant.rules.modal.representativeMessage": "Try a message",
  "tenant.rules.modal.testPassed": "Found",
  "tenant.rules.modal.testRequired": "Try a message before you publish.",
  "tenant.rules.actions.testing": "Trying…",
  "tenant.rules.actions.runTest": "Try it",
  "tenant.rules.actions.dismiss": "Dismiss",
  "tenant.rules.actions.refresh": "Refresh",
  "tenant.rules.actions.refreshing": "Refreshing…",
  "tenant.rules.actions.compare": "Compare",
  "tenant.rules.actions.comparing": "Comparing…",
  "tenant.rules.actions.activateEllipsis": "Publish…",
  "tenant.rules.actions.rollbackEllipsis": "Restore…",
  "tenant.rules.actions.cancel": "Cancel",
  "tenant.rules.actions.recording": "Saving…",
  "tenant.rules.actions.activateVersion": "Publish version",
  "tenant.rules.actions.createRollback": "Restore version",
  "tenant.rules.actions.testingSafely": "Trying…",
  "tenant.rules.actions.runSafeTest": "Try it",
  "tenant.rules.actions.saving": "Saving…",
  "tenant.deliveries.table.case": "Case",
  "tenant.deliveries.table.group": "To",
  "tenant.deliveries.table.message": "Message",
  "tenant.deliveries.table.status": "Status",
  "tenant.deliveries.table.updated": "When",
  "tenant.deliveries.table.openCase": "Open case {reference}",
  "tenant.deliveries.table.noCase": "No case",
  "tenant.deliveries.contentRedacted": "Message hidden",
  "tenant.deliveries.terminalFailureHelp":
    "This message will not be sent again by itself.",
  "tenant.deliveries.correctedReply": "Send a new reply from the case",
  "tenant.deliveries.resolveEarlierPart": "Waiting for the part before it",
  "tenant.deliveries.hold.reasonLabel": "Why it is waiting",
  "tenant.deliveries.hold.reason.waiting_for_earlier_delivery":
    "Waiting for an earlier message",
  "tenant.deliveries.hold.inspectEarlier": "Open the earlier message",
  "tenant.deliveries.hold.reason.waiting_for_inbound":
    "Waiting for the customer to message first",
  "tenant.deliveries.hold.reason.rate_limited":
    "Waiting so WhatsApp does not get too many messages at once",
  "tenant.deliveries.hold.reason.policy_paused":
    "Sending is paused for this workspace",
  "tenant.deliveries.hold.reason.connection_not_ready":
    "Waiting for the number to reconnect",
  "tenant.deliveries.hold.reason.destination_unavailable":
    "Waiting for the chat to become available",
  "tenant.deliveries.hold.reason.waiting":
    "Waiting until it is safe to try again",
  "tenant.deliveries.hold.nextAttempt": "Next try:",
  "tenant.deliveries.hold.expires": "Stops waiting:",
  "tenant.deliveries.filterLabel": "Show messages",
  "tenant.deliveries.empty.title": "No messages sent yet",
  "tenant.deliveries.empty.body": "Messages your team sends appear here.",
  "tenant.deliveries.empty.filteredTitle": "No messages match",
  "tenant.deliveries.operatorReview": "To check",
  "tenant.deliveries.filters.all": "All",
  "tenant.deliveries.filters.needsAttention": "Not sent",
  "tenant.deliveries.filters.delivered": "Delivered",
  "tenant.deliveries.filters.queued": "Waiting",
  "tenant.deliveries.preview.title": "Details are not available here",
  "tenant.deliveries.preview.body":
    "Open a live workspace to see message details and try again.",
  "tenant.deliveries.errors.reveal": "The message could not be shown.",
  "tenant.deliveries.errors.revealAccess":
    "You can read this message only if you can open its conversation. Ask a workspace admin for access.",
  "tenant.deliveries.errors.reviewQueue": "The list could not be loaded.",
  "tenant.deliveries.errors.details":
    "The message details could not be loaded.",
  "tenant.deliveries.errors.reviewDetails": "This item could not be loaded.",
  "tenant.deliveries.errors.reviewAction":
    "We could not confirm that your choice was saved.",
  "tenant.deliveries.errors.loadOlder": "Older messages could not be loaded.",
  "tenant.deliveries.loadOlder": "Load older messages",
  "tenant.deliveries.loadingOlder": "Loading older messages…",
  "tenant.deliveries.reveal.title": "Show this message?",
  "tenant.deliveries.reveal.body":
    "Open it only to solve a problem with this message. It hides again within a minute, and the audit log records that you opened it.",
  "tenant.deliveries.reveal.cancelLabel": "Close without showing the message",
  "tenant.deliveries.actions.hide": "Hide",
  "tenant.deliveries.actions.revealEllipsis": "Show…",
  "tenant.deliveries.actions.retry": "Try again",
  "tenant.deliveries.actions.retrying": "Trying…",
  "tenant.deliveries.actions.reviewOutcome": "Check",
  "tenant.deliveries.actions.inspect": "Open message",
  "tenant.deliveries.actions.cancel": "Cancel",
  "tenant.deliveries.actions.revealing": "Opening…",
  "tenant.deliveries.actions.revealAndAudit": "Show message",
  "tenant.deliveries.actions.reauthenticate": "Sign in again",
  "tenant.deliveries.review.loading": "Loading…",
  "tenant.deliveries.review.unavailable": "The list is not available",
  "tenant.deliveries.review.reason": "What happened",
  "tenant.deliveries.review.context": "Where",
  "tenant.deliveries.review.source": "Direction",
  "tenant.deliveries.review.created": "When",
  "tenant.deliveries.review.action": "Action",
  "tenant.deliveries.review.workspace": "Workspace",
  "tenant.deliveries.review.methodUnavailable": "Kind of number not recorded",
  "tenant.deliveries.review.review": "Check",
  "tenant.deliveries.review.emptyTitle": "Nothing to check",
  "tenant.deliveries.review.reason.identifier_limit_exceeded":
    "Too many references in one message",
  "tenant.deliveries.review.reason.media_malware_detected":
    "Unsafe file blocked",
  "tenant.deliveries.review.reason.media_too_large": "File is too large",
  "tenant.deliveries.review.reason.media_type_unsafe":
    "File type is not allowed",
  "tenant.deliveries.review.reason.media_download_rejected":
    "File could not be received",
  "tenant.deliveries.review.reason.outbound_media_rejected":
    "File could not be sent",
  "tenant.deliveries.review.reason.provider_delivery_failed":
    "A message was not sent",
  "tenant.deliveries.review.reason.provider_outcome_unknown":
    "Was this message sent?",
  "tenant.deliveries.review.reason.non_retryable_review":
    "A message stopped before it was finished",
  "tenant.deliveries.review.reason.group_action_outcome_unknown":
    "Was this action done?",
  "tenant.deliveries.review.reason.unknown": "Needs a person to check",
  "tenant.deliveries.review.summary.identifier_limit_exceeded":
    "The message had more references than this workspace allows.",
  "tenant.deliveries.review.summary.media_malware_detected":
    "The file did not pass the safety check.",
  "tenant.deliveries.review.summary.media_too_large":
    "The file is over the size limit.",
  "tenant.deliveries.review.summary.media_type_unsafe":
    "This workspace does not accept this file type.",
  "tenant.deliveries.review.summary.media_download_rejected":
    "The file could not be received safely.",
  "tenant.deliveries.review.summary.outbound_media_rejected":
    "The file did not pass the safety check.",
  "tenant.deliveries.review.summary.provider_delivery_failed":
    "Decide what to do with it.",
  "tenant.deliveries.review.summary.provider_outcome_unknown":
    "WhatsApp did not confirm it. Look in the chat before you decide.",
  "tenant.deliveries.review.summary.non_retryable_review":
    "It cannot continue by itself.",
  "tenant.deliveries.review.summary.group_action_outcome_unknown":
    "The other system did not confirm it. Look there before you decide.",
  "tenant.deliveries.review.summary.unknown":
    "Decide what to do with this item. Technical details are hidden.",
  "tenant.deliveries.review.source.inbound": "Received",
  "tenant.deliveries.review.source.outbound": "Sent out",
  "tenant.deliveries.review.source.unknown": "Not recorded",
  "tenant.deliveries.review.item": "Item to check",
  "tenant.deliveries.review.loadingEvidence": "Loading…",
  "tenant.deliveries.review.itemUnavailable": "This item is not available",
  "tenant.deliveries.review.readOnly": "You can look but not decide",
  "tenant.deliveries.review.readOnlyBody":
    "Someone with permission has to choose what happens next.",
  "tenant.deliveries.review.actionUnconfirmed": "Your choice was not confirmed",
  "tenant.deliveries.review.safeEvidence": "What we know",
  "tenant.deliveries.review.metadata.reference_count": "References found",
  "tenant.deliveries.review.metadata.configured_limit": "Allowed",
  "tenant.deliveries.review.metadata.media_type": "File type",
  "tenant.deliveries.review.metadata.media_size": "File size",
  "tenant.deliveries.review.metadata.error_code": "Problem code",
  "tenant.deliveries.review.metadata.attempt_count": "Tries",
  "tenant.deliveries.review.metadata.retry_requires_confirmation":
    "Must be checked before trying again",
  "tenant.deliveries.review.metadata.action_key": "Action",
  "tenant.deliveries.review.metadata.yes": "Yes",
  "tenant.deliveries.review.metadata.no": "No",
  "tenant.deliveries.review.metadata.unavailable": "Not available",
  "tenant.deliveries.review.groupAction.title": "Was this action done?",
  "tenant.deliveries.review.groupAction.body":
    "It may already be done. Look in the other system first. WasalX will not do it again unless you ask.",
  "tenant.deliveries.review.groupAction.alreadyCompleted": "It was done",
  "tenant.deliveries.review.groupAction.confirmTitle":
    "Record this action as done?",
  "tenant.deliveries.review.groupAction.confirmBody":
    "Confirm that you looked in the other system and the action was done. It will not be done again.",
  "tenant.deliveries.review.groupAction.recording": "Saving…",
  "tenant.deliveries.review.groupAction.retryEllipsis": "Do it again…",
  "tenant.deliveries.review.groupAction.retryLabel":
    "Confirm doing the action again",
  "tenant.deliveries.review.groupAction.retryWarning":
    "Only do it again if you checked that it was not done. Otherwise it happens twice.",
  "tenant.deliveries.review.groupAction.type": "Type",
  "tenant.deliveries.review.groupAction.confirmRetry": "I checked, do it again",
  "tenant.deliveries.review.deliveryOutcome.title": "Did the message arrive?",
  "tenant.deliveries.review.noFurther.title": "Stop trying…",
  "tenant.deliveries.review.noFurther.body":
    "It may already have arrived. It is never sent again, and later messages can go ahead. This does not take the message back.",
  "tenant.deliveries.review.noFurther.confirm": "Stop trying",
  "tenant.deliveries.review.deliveryOutcome.body":
    "It may already be in the chat. Look there first. WasalX will not send it again unless you ask.",
  "tenant.deliveries.review.deliveryOutcome.sent": "It was sent",
  "tenant.deliveries.review.deliveryOutcome.confirmTitle":
    "Record this message as sent?",
  "tenant.deliveries.review.deliveryOutcome.confirmBody":
    "Confirm that you looked in the chat and found this message. It will not be sent again.",
  "tenant.deliveries.review.deliveryOutcome.recording": "Saving…",
  "tenant.deliveries.review.deliveryOutcome.retryEllipsis": "Send again…",
  "tenant.deliveries.review.deliveryOutcome.retryLabel":
    "Confirm sending again",
  "tenant.deliveries.review.deliveryOutcome.retryWarning":
    "Only send it again if you checked that it is not in the chat. Otherwise the customer gets it twice.",
  "tenant.deliveries.review.deliveryOutcome.confirmRetry":
    "I checked, send again",
  "tenant.deliveries.review.reprocessTitle": "Fix the reference and try again",
  "tenant.deliveries.review.reprocessBody":
    "Enter one reference that matches one rule. The original message is not kept.",
  "tenant.deliveries.review.activeRule": "Rule",
  "tenant.deliveries.review.selectRule": "Choose a rule",
  "tenant.deliveries.review.ruleRequired": "Choose a rule.",
  "tenant.deliveries.review.correctedReference": "Correct reference",
  "tenant.deliveries.review.referencePlaceholder": "For example, ABC1234567",
  "tenant.deliveries.review.referenceRequired": "Enter the correct reference.",
  "tenant.deliveries.review.referenceTooLong":
    "Shorten the reference to {max} characters or fewer.",
  "tenant.deliveries.review.queuing": "Trying…",
  "tenant.deliveries.review.validateReprocess": "Check and try again",
  "tenant.deliveries.review.closeTitle": "Close this item",
  "tenant.deliveries.review.resolution": "Result",
  "tenant.deliveries.review.closed.resolved": "Checked",
  "tenant.deliveries.review.closed.discarded": "Dismissed",
  "tenant.deliveries.review.closed.summary":
    "Nothing left to do. It was: {reason}",
  "tenant.deliveries.review.resolutionNoAction": "Nothing to do",
  "tenant.deliveries.review.resolutionCorrected": "Settings fixed",
  "tenant.deliveries.review.resolutionExternal": "Handled somewhere else",
  "tenant.deliveries.review.resolve": "Save and close",
  "tenant.deliveries.review.discardEllipsis": "Dismiss…",
  "tenant.deliveries.review.confirmDiscardLabel": "Dismiss this item?",
  "tenant.deliveries.review.confirmDiscardBody":
    "It closes without trying again. Rejected content cannot be brought back.",
  "tenant.deliveries.review.confirmDiscard": "Dismiss",
  "tenant.deliveries.detail.title": "Message details",
  "tenant.deliveries.detail.loading": "Loading…",
  "tenant.deliveries.detail.unavailable": "The details are not available",
  "tenant.deliveries.detail.notFoundTitle": "This message was not found",
  "tenant.deliveries.detail.notFoundBody":
    "It may have been removed, or it may belong to another workspace.",
  "tenant.deliveries.detail.back": "Back to messages",
  "tenant.deliveries.detail.currentState": "Details",
  "tenant.deliveries.detail.channel": "Channel",
  "tenant.deliveries.detail.attempts": "Tries",
  "tenant.deliveries.detail.observedBody": "For one person in the group",
  "tenant.deliveries.detail.ignoredBody": "Arrived late and changed nothing",
  "tenant.support.loading": "Loading support requests…",
  "tenant.support.unavailable": "Support requests unavailable",
  "tenant.support.errors.load": "Support access could not be loaded.",
  "tenant.support.errors.decision": "We could not confirm your choice.",
  "tenant.support.actions.retry": "Try again",
  "tenant.support.actions.reauthenticate": "Sign in again",
  "tenant.support.actions.denyEllipsis": "Deny…",
  "tenant.support.actions.approveEllipsis": "Allow…",
  "tenant.support.actions.revokeEllipsis": "End access…",
  "tenant.support.actions.cancel": "Cancel",
  "tenant.support.actions.recording": "Saving…",
  "tenant.support.actions.approve": "Allow access",
  "tenant.support.actions.deny": "Deny request",
  "tenant.support.actions.revoke": "End access now",
  "tenant.support.drawer.decisionUnconfirmed": "Your choice is not confirmed",
  "tenant.support.drawer.decisionReason": "Reason",
  "tenant.support.drawer.approveTitle": "Allow WasalX support to look in?",
  "tenant.support.drawer.denyTitle": "Deny this request?",
  "tenant.support.drawer.revokeTitle": "End access now?",
  "tenant.support.drawer.approveBody": "Access ends by itself after this time. You can end it sooner.",
  "tenant.support.drawer.reasonBody":
    "Give a short reason. It is saved in the audit log and cannot be changed later.",
  "tenant.support.drawer.grantedMinutes": "Minutes",
  "tenant.support.drawer.minutesRange":
    "Enter a whole number of minutes from {min} to {max}.",
  "tenant.support.drawer.reasonShort":
    "Enter a reason with at least {min} characters.",
  "tenant.support.drawer.reasonControl":
    "Write the reason on one line without tabs or control characters.",
  "tenant.support.drawer.reasonPlaceholder":
    "Why access is not needed or must end",
  "tenant.audit.actor.automation": "WasalX",
  "tenant.audit.actor.member": "Team member",
  "tenant.audit.actor.agent": "Agent",
  "tenant.audit.actor.support": "WasalX support",
  "tenant.audit.action.groupTicketLinked": "linked a group to a case",
  "tenant.audit.action.groupRead": "read group activity",
  "tenant.audit.action.groupMessageQueued": "sent a group message",
  "tenant.audit.action.groupReactionQueued": "reacted to a group message",
  "tenant.audit.action.groupReactionRemovalQueued":
    "asked to remove a group reaction",
  "tenant.audit.action.mailRoutePinned": "set where an email goes",
  "tenant.audit.action.mailRouteApplied": "sent an email to its team",
  "tenant.audit.action.mailRouteOverridden": "changed where an email goes",
  "tenant.audit.action.workspaceDeliveryRetry":
    "asked to send a message again from the help desk",
  "tenant.audit.search": "Person or action",
  "tenant.audit.scope.label": "Activity",
  "tenant.audit.scope.relevant": "Important activity",
  "tenant.audit.scope.all": "All activity",
  "tenant.audit.filteredCount": "{count} events shown",
  "tenant.audit.filteredCount.one": "{count} event shown",
  "tenant.audit.noMatchesTitle": "No matching activity",
  "tenant.audit.emptyTitle": "No activity yet",
  "tenant.audit.loadOlder": "Load older activity",
  "tenant.audit.loadingOlder": "Loading older activity…",
  "tenant.audit.allLoaded": "All activity is loaded",
  "tenant.audit.errors.loadOlder": "Older activity could not be loaded.",
  "tenant.audit.errors.refresh": "Activity could not be refreshed.",
  "tenant.audit.action.connectionReauthentication":
    "asked to sign a WhatsApp number in again",
  "tenant.audit.action.deliveryRetryScheduled":
    "scheduled a message to be sent again",
  "tenant.audit.action.pluginActionTested": "tested an action",
  "tenant.audit.action.pluginActionCreated": "created an action",
  "tenant.audit.action.pluginActionUpdated": "updated an action",
  "tenant.audit.action.pluginActionRestored": "restored a version of an action",
  "tenant.audit.action.pluginCredentialPrepared": "saved a key for an action",
  "tenant.audit.category.plugin": "updated an action",
  "tenant.audit.category.connection": "changed a WhatsApp number",
  "tenant.audit.category.routing": "changed which team customers go to",
  "tenant.audit.category.case": "changed a case link",
  "tenant.audit.category.review": "updated a review",
  "tenant.audit.category.workspaceIntegration":
    "changed the help desk connection",
  "tenant.audit.category.audit": "used the audit log",
  "tenant.audit.category.delivery": "updated a message",
  "tenant.audit.category.group": "changed a group",
  "tenant.audit.category.rule": "changed a rule",
  "tenant.audit.category.bot": "changed a bot conversation or setup",
  "tenant.audit.category.privacy": "updated a privacy request",
  "tenant.audit.category.team": "changed team access",
  "tenant.audit.category.invitation": "updated an invitation",
  "tenant.audit.category.support": "changed support access",
  "tenant.audit.category.settings": "changed the workspace settings",
  "tenant.audit.category.workspace": "made a change in the workspace",
  "tenant.audit.errors.export": "The audit export could not be created.",
  "tenant.audit.export.open": "Export",
  "tenant.audit.export.notice": "Audit log from {from} to {to} downloaded.",
  "tenant.audit.export.dismissLabel": "Dismiss export confirmation",
  "tenant.audit.export.title": "Export the audit log",
  "tenant.audit.export.body": "Passwords, keys and messages are left out.",
  "tenant.audit.export.close": "Close audit export",
  "tenant.audit.export.from": "From (UTC)",
  "tenant.audit.export.through": "Through (UTC)",
  "tenant.audit.export.maximumRows": "Maximum rows",
  "tenant.audit.export.audited": "This export is recorded",
  "tenant.audit.export.auditedBody":
    "Added to the audit log.",
  "tenant.audit.export.preparing": "Preparing…",
  "tenant.audit.export.download": "Download CSV",
  "tenant.audit.actions.dismiss": "Dismiss",
  "tenant.audit.actions.cancel": "Cancel",
  "tenant.privacy.notice.correctionSubmitted": "Correction requested.",
  "tenant.privacy.notice.deleteSubmitted": "Deletion requested.",
  "tenant.privacy.notice.downloadReady": "The file is ready to open.",
  "tenant.privacy.notice.exportSubmitted": "Export requested.",
  "tenant.privacy.notice.holdCreated": "Protected from deletion.",
  "tenant.privacy.notice.holdReleased": "Released.",
  "tenant.privacy.notice.policySaved":
    "Saved",
  "tenant.privacy.notice.requestRetried": "The request will be tried again.",
  "tenant.privacy.placeholder.holdReason":
    "For example, a legal review and who is responsible",
  "tenant.privacy.policy.accessMissing":
    "Data cannot be deleted until the help desk is ready.",
  "tenant.privacy.policy.diagnosticHours":
    "Details of messages that opened no case (hours)",
  "tenant.privacy.policy.exportHours": "Exported files (hours)",
  "tenant.privacy.policy.exportLifetime": "Exported files",
  "tenant.privacy.policy.includeOpen": "Delete from open cases too",
  "tenant.privacy.policy.label": "How long data is kept",
  "tenant.privacy.policy.lifecycle": "Automatic cleanup",
  "tenant.privacy.policy.mediaDays": "Files (days)",
  "tenant.privacy.policy.mediaRetention": "Files",
  "tenant.privacy.policy.readOnly": "Only the owner can change this",
  "tenant.privacy.policy.resolvedDays": "Messages (days)",
  "tenant.privacy.policy.resolvedHelp":
    "Counted from when the case closes.",
  "tenant.privacy.policy.resolvedRetention": "Messages",
  "tenant.privacy.policy.title": "Keep data for",
  "tenant.privacy.policy.unmatchedDiagnostics":
    "Details of messages that opened no case",
  "tenant.privacy.release.cancelAria": "Close",
  "tenant.privacy.release.confirmOwner":
    "The person responsible for this data agreed",
  "tenant.privacy.release.confirmOwnerBody":
    "It takes effect now and is saved in the audit log.",
  "tenant.privacy.release.title": "Release this data?",
  "tenant.privacy.release.value": "Protected value",
  "tenant.privacy.request.correction": "Correction",
  "tenant.privacy.request.delete": "Deletion",
  "tenant.privacy.request.export": "Export",
  "tenant.privacy.requestDialog.closeAria": "Close",
  "tenant.privacy.requestDialog.confirmationAria": "Type {phrase} to confirm",
  "tenant.privacy.requestDialog.deleteTitle": "Delete data",
  "tenant.privacy.requestDialog.exportLimits": "Export limits",
  "tenant.privacy.requestDialog.exportLimitsBody":
    "Up to 250 cases, 5,000 messages and 50 MB. Each link works for five minutes at most.",
  "tenant.privacy.requestDialog.exportTitle": "Export data",
  "tenant.privacy.requestDialog.irreversible": "This action cannot be undone",
  "tenant.privacy.requestDialog.irreversibleBody":
    "Sign in within the last five minutes. Protected data and messages that are not confirmed stop the deletion.",
  "tenant.privacy.requestDialog.scopeHelp":
    "Hidden from the audit log.",
  "tenant.privacy.requestDialog.typeToConfirm": "Type",
  "tenant.privacy.requests.emptyTitle": "No requests yet",
  "tenant.privacy.requests.expires": "Expires",
  "tenant.privacy.requests.part": "File {number}",
  "tenant.privacy.requests.title": "Requests",
  "tenant.privacy.retry.authRequired": "Sign in again first",
  "tenant.privacy.retry.authRequiredBody":
    "Sign in within the last five minutes. Protected data is checked again before anything is deleted.",
  "tenant.privacy.retry.cancelAria": "Close",
  "tenant.privacy.retry.deleteTitle": "Try the deletion again?",
  "tenant.privacy.retry.exportTitle": "Try the export again?",
  "tenant.privacy.retry.safeExport": "Export again",
  "tenant.privacy.retry.safeExportBody":
    "If the earlier file is complete, you get that one.",
  "tenant.privacy.scope.case": "Case",
  "tenant.privacy.scope.group": "Group",
  "tenant.privacy.scope.groupHistory": "Group history",
  "tenant.privacy.scope.participant": "Participant",
  "tenant.privacy.scope.reference": "Reference number",
  "tenant.privacy.recovery.unknown":
    "We do not know yet if your request was received. Check it before you start another.",
  "tenant.privacy.recovery.help":
    "Checking does not send it again. You can cancel only if it was never received.",
  "tenant.privacy.recovery.check": "Check again",
  "tenant.privacy.recovery.cancel": "Cancel the request",
  "tenant.privacy.recovery.cancelled":
    "The request was never received. You can start again.",
  "tenant.privacy.recovery.storage":
    "An earlier request could not be read. Keep this page open and reload before you continue.",
  "tenant.privacy.recovery.confirmed":
    "Your earlier request was received. See the list for its status.",
  "tenant.privacy.target.caseNumber": "Case number",
  "tenant.privacy.target.customerEmail": "Customer email",
  "tenant.privacy.target.caseHelp": "Use the number shown in the inbox.",
  "tenant.privacy.target.customerHelp": "Use the customer’s exact email.",
  "tenant.privacy.target.caseInvalid": "Enter the case number using digits only.",
  "tenant.privacy.target.customerInvalid": "Enter the customer’s full email address.",
  "tenant.privacy.target.caseUnchecked": "Check this case before you continue.",
  "tenant.privacy.target.customerUnchecked": "Check this customer before you continue.",
  "tenant.privacy.target.checkCase": "Check case",
  "tenant.privacy.target.checkCustomer": "Check customer",
  "tenant.privacy.target.loading": "Checking…",
  "tenant.privacy.target.selectedCase": "Selected case",
  "tenant.privacy.target.selectedCustomer": "Selected customer",
  "tenant.privacy.target.review": "Check that this is the right one.",
  "tenant.privacy.target.failed":
    "This could not be checked. Check what you typed and try again.",
  "tenant.privacy.target.notFound": "Nothing matches what you typed.",
  "tenant.privacy.target.stale": "This changed. Check it again.",
  "tenant.privacy.scope.tenant": "Whole workspace",
  "tenant.privacy.scope.user": "Customer",
  "tenant.privacy.stage.completed": "Completed",
  "tenant.privacy.stage.discovery": "Finding the data",
  "tenant.privacy.stage.pending": "Waiting",
  "tenant.privacy.stage.writeArtifact": "Preparing the file",
  "tenant.privacy.summary.byteSize": "Export size",
  "tenant.privacy.summary.messageCount": "Messages",
  "tenant.privacy.summary.targetsDiscovered": "Items found",
  "tenant.privacy.summary.ticketCount": "Cases",
  "tenant.privacy.table.reason": "Reason",
  "tenant.privacy.table.scope": "Which data",
  "tenant.privacy.table.updated": "Updated",
  "tenant.privacy.validation.range": "{name} must be between {min} and {max}.",
  "tenant.privacy.value.active": "Active",
  "tenant.privacy.value.paused": "Paused",
  "tenant.connection.actionReason": "Attention needed",
  "tenant.connection.authorization.completing": "Finishing…",
  "tenant.connection.authorization.failedTitle": "WhatsApp was not linked",
  "tenant.connection.authorization.ownerRequired":
    "A workspace owner must do this step.",
  "tenant.connection.authorization.pairing.codeBody":
    "Enter this code in WhatsApp before it expires.",
  "tenant.connection.authorization.pairing.codeLabel": "Code for WhatsApp",
  "tenant.connection.authorization.pairing.invalidNumber":
    "Enter the full number with its country code, such as +12025550100.",
  "tenant.connection.authorization.pairing.issued": "Code ready.",
  "tenant.connection.authorization.pairing.number": "WhatsApp number",
  "tenant.connection.authorization.pairing.numberExample": "+12025550100",
  "tenant.connection.authorization.pairing.request": "Get code",
  "tenant.connection.authorization.pairing.useInstead": "Use a code instead",
  "tenant.connection.authorization.passkey.accepted":
    "Passkey accepted. Waiting for WhatsApp.",
  "tenant.connection.authorization.passkey.advancedBody":
    "Use this only if the browser extension does not work. Make sure you are on WhatsApp Web, and never paste code into another site.",
  "tenant.connection.authorization.passkey.advancedTitle":
    "Passkey step by hand",
  "tenant.connection.authorization.passkey.assertionLabel":
    "Answer from WhatsApp Web",
  "tenant.connection.authorization.passkey.assertionRequired":
    "Paste the answer from WhatsApp Web.",
  "tenant.connection.authorization.passkey.assertionPlaceholder":
    '{"id":"…","rawId":"…","type":"public-key","response":{…}}',
  "tenant.connection.authorization.passkey.challengeCopied":
    "Copied. It works only while this step is open.",
  "tenant.connection.authorization.passkey.challengeLabel":
    "Text for WhatsApp Web",
  "tenant.connection.authorization.passkey.confirmCode": "The codes match",
  "tenant.connection.authorization.passkey.confirmationAccepted":
    "Code confirmed. Waiting for WhatsApp.",
  "tenant.connection.authorization.passkey.confirmationBody":
    "Check that WhatsApp shows the same code.",
  "tenant.connection.authorization.passkey.confirmationCode":
    "Confirmation code",
  "tenant.connection.authorization.passkey.continueExtension":
    "Continue with browser extension",
  "tenant.connection.authorization.passkey.copyChallenge": "Copy text",
  "tenant.connection.authorization.passkey.extensionBoundary":
    "The extension opens WhatsApp Web and handles only this step.",
  "tenant.connection.authorization.passkey.hideAdvanced": "Hide manual steps",
  "tenant.connection.authorization.passkey.installChromium":
    "Install for Chrome or Edge",
  "tenant.connection.authorization.passkey.installFirefox":
    "Install for Firefox",
  "tenant.connection.authorization.passkey.intro":
    "WhatsApp asks for your passkey. The official browser extension takes you through it on WhatsApp Web.",
  "tenant.connection.authorization.passkey.openGuide":
    "Open the extension guide",
  "tenant.connection.authorization.passkey.refreshCode": "Refresh code",
  "tenant.connection.authorization.passkey.showAdvanced": "Do it by hand",
  "tenant.connection.authorization.passkey.showCode": "Show confirmation code",
  "tenant.connection.authorization.passkey.stepFetch":
    "Continue once to get the text.",
  "tenant.connection.authorization.passkey.stepPaste":
    "Paste only the answer below.",
  "tenant.connection.authorization.passkey.stepSign":
    "Follow the official guide on WhatsApp Web.",
  "tenant.connection.authorization.passkey.submitAssertion": "Send answer",
  "tenant.connection.authorization.qr.alt": "QR code to link this number",
  "tenant.connection.authorization.qr.checkNew": "Check for a new QR code",
  "tenant.connection.authorization.qr.currentLabel": "WhatsApp QR code",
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
  "tenant.connection.authorization.qr.restart": "Start again with a QR code",
  "tenant.connection.authorization.qr.scanBody":
    "Open WhatsApp on your phone, go to Linked devices, and scan this code.",
  "tenant.connection.authorization.qr.scanTitle": "Scan with WhatsApp",
  "tenant.connection.authorization.qr.sequence": "Code {current} of {total}",
  "tenant.connection.authorization.qr.show": "Show QR code",
  "tenant.connection.authorization.qr.until": "Valid until {time}",
  "tenant.connection.authorization.qr.validFor": "Valid for {duration}",
  "tenant.connection.authorization.refreshForAction": "Waiting for WhatsApp.",
  "tenant.connection.authorization.scan.acknowledged": "Scan saved",
  "tenant.connection.authorization.scan.connected": "WhatsApp is connected.",
  "tenant.connection.authorization.scan.connectedBody":
    "Confirm that you scanned the code to finish.",
  "tenant.connection.authorization.scan.connectedTitle": "Scan completed",
  "tenant.connection.authorization.scan.finished": "I finished scanning",
  "tenant.connection.authorization.scan.recorded": "Scan saved.",
  "tenant.connection.authorization.scan.waiting":
    "Waiting for WhatsApp to connect.",
  "tenant.connection.authorization.signInRequired":
    "Sign in before you ask for a new code.",
  "tenant.connection.authorization.title": "Link WhatsApp",
  "tenant.connection.authorization.unavailableForState":
    "You cannot link WhatsApp now. Number status: {state}.",
  "tenant.connection.authorization.waitForLifecycle":
    "Wait until the current change to this number finishes.",
  "tenant.connection.detailsLabel": "Number details",
  "tenant.dialog.discard.title": "Discard unsaved changes?",
  "tenant.dialog.discard.body": "Your changes have not been saved.",
  "tenant.dialog.discard.keepEditing": "Keep editing",
  "tenant.dialog.discard.confirm": "Discard changes",
  "tenant.connection.disconnect.confirm": "Disconnect WhatsApp",
  "tenant.connection.disconnect.confirmationLabel": "Confirmation phrase",
  "tenant.connection.disconnect.open": "Disconnect",
  "tenant.connection.disconnect.phrase": "DISCONNECT",
  "tenant.connection.disconnect.typePrefix": "Type",
  "tenant.connection.disconnect.typeSuffix": "to confirm.",
  "tenant.connection.dismiss": "Dismiss",
  "tenant.connection.errors.assertionInvalid":
    "The pasted assertion is invalid.",
  "tenant.connection.errors.challengeCopy":
    "The browser could not copy the challenge. Select it from the advanced field instead.",
  "tenant.connection.errors.confirmationLoad":
    "The confirmation code could not be loaded.",
  "tenant.connection.errors.confirmationSubmit":
    "The confirmation could not be submitted.",
  "tenant.connection.errors.lifecycle": "We could not confirm this change.",
  "tenant.connection.errors.load": "The number could not be loaded.",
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
    "Finish the WhatsApp step below.",
  "tenant.connection.guidance.actionRequired.title": "Action required",
  "tenant.connection.guidance.metaActionRequired.body":
    "Check or replace the Meta access token below, then reconnect.",
  "tenant.connection.guidance.awaitingInbound.body":
    "WhatsApp is connected, but no message has arrived yet. Send one to this number to check it.",
  "tenant.connection.guidance.awaitingInbound.title": "Send a test message",
  "tenant.connection.guidance.metaRoutingRequired.title":
    "Finish the Meta setup",
  "tenant.connection.guidance.metaRoutingRequired.body":
    "Finish who answers in WhatsApp below. WasalX must check the settings at Meta before new messages can arrive.",
  "tenant.connection.guidance.metaRoutingHeld.title":
    "The Meta setup is on hold",
  "tenant.connection.guidance.metaRoutingHeld.body":
    "Check who answers in WhatsApp below, with help from WasalX support, before you send another test message.",
  "tenant.connection.guidance.awaitingAuthorization.body":
    "Scan the code or use a code in WhatsApp.",
  "tenant.connection.guidance.awaitingAuthorization.title":
    "Link WhatsApp to finish",
  "tenant.connection.guidance.connecting.body": "This usually takes a moment.",
  "tenant.connection.guidance.connecting.title": "Connecting to WhatsApp",
  "tenant.connection.guidance.degraded.body":
    "Messages may be late. Reconnect if this continues.",
  "tenant.connection.guidance.degraded.title": "This number needs attention",
  "tenant.connection.guidance.duplicateDetected.body":
    "WasalX is removing only the extra one. The first one keeps working.",
  "tenant.connection.guidance.duplicateDetected.title":
    "This number was linked twice",
  "tenant.connection.guidance.duplicateRemoved.body":
    "Use the first one. It still works.",
  "tenant.connection.guidance.duplicateRemoved.title":
    "Duplicate number removed",
  "tenant.connection.guidance.failed.body":
    "Check what happened last, then reconnect.",
  "tenant.connection.guidance.failed.title": "Could not connect",
  "tenant.connection.guidance.paused.body":
    "No messages are sent or received until you start it again.",
  "tenant.connection.guidance.paused.title": "Number paused",
  "tenant.connection.guidance.provisioning.body":
    "This usually takes a moment.",
  "tenant.connection.guidance.provisioning.title": "Preparing the number",
  "tenant.connection.guidance.revoked.body":
    "Connect it again to receive messages.",
  "tenant.connection.guidance.revoked.title": "Number disconnected",
  "tenant.connection.guidance.working.body":
    "Ready to send and receive messages.",
  "tenant.connection.guidance.working.title": "Connected",
  "tenant.connection.guidance.verifying.body":
    "This takes a moment. It is ready when the check passes.",
  "tenant.connection.guidance.verifying.title": "Checking the number",
  "tenant.connections.inboundNotVerified": "No message has arrived yet",
  "tenant.connection.health.authorization": "Link to WhatsApp",
  "tenant.connection.health.lastVerification": "Last check at Meta",
  "tenant.connection.health.lastVerificationPassed":
    "Last check passed. Access now is not checked",
  "tenant.connection.health.connectionTime": "Time to connect",
  "tenant.connection.health.lastConnection": "Last WhatsApp update",
  "tenant.connection.health.lastHealth": "Last check",
  "tenant.connection.health.mode": "Kind of link",
  "tenant.connection.health.secureRoute": "Receiving messages",
  "tenant.connection.health.title": "Status",
  "tenant.connection.latestOperation.attempts": "Tries",
  "tenant.connection.lifecycle.accepted": "{action} requested.",
  "tenant.connection.lifecycle.action.disconnect": "Disconnect",
  "tenant.connection.lifecycle.action.operation": "Update",
  "tenant.connection.lifecycle.action.pause": "Pause",
  "tenant.connection.lifecycle.action.restart": "Reconnect",
  "tenant.connection.lifecycle.action.start": "Start",
  "tenant.connection.lifecycle.action.sync": "Refresh groups",
  "tenant.connection.lifecycle.alreadyAccepted":
    "{action} was already requested.",
  "tenant.connection.lifecycle.automaticGroups":
    "Groups refresh on their own. You can refresh them here only if that fails.",
  "tenant.connection.lifecycle.duplicateDisabled":
    "This is a duplicate. Use the number that already works.",
  "tenant.connection.lifecycle.pending": "{action} is {state}.",
  "tenant.connection.lifecycle.readOnly":
    "You can see this number but not change it.",
  "tenant.connection.sendPolicy.title": "Messages to groups",
  "tenant.connection.sendPolicy.initiationTitle":
    "Agents can start messages in groups",
  "tenant.connection.sendPolicy.initiationBody":
    "Sending limits and access rules still apply.",
  "tenant.connection.sendPolicy.initiationToggle":
    "Agents can start messages in groups",
  "tenant.connection.sendPolicy.reason": "Reason for this change",
  "tenant.connection.sendPolicy.reasonHelp": "Saved in the audit log.",
  "tenant.connection.sendPolicy.reasonTooShort":
    "Enter a reason of at least {min} characters.",
  "tenant.connection.sendPolicy.loading": "Loading…",
  "tenant.connection.sendPolicy.saved": "Saved.",
  "tenant.connection.sendPolicy.readOnly":
    "You can see this setting but not change it.",
  "tenant.connection.sendPolicy.unavailable":
    "This number has no setting for group messages.",
  "tenant.connection.sendPolicy.unavailableTitle": "Not available",
  "tenant.connection.sendPolicy.errors.load":
    "This setting could not be loaded.",
  "tenant.connection.sendPolicy.errors.save":
    "This setting could not be saved.",
  "tenant.connection.lifecycle.state.action_required": "waiting for you",
  "tenant.connection.lifecycle.state.awaiting_auth": "waiting to be linked",
  "tenant.connection.lifecycle.state.connecting": "connecting",
  "tenant.connection.lifecycle.state.degraded": "unstable",
  "tenant.connection.lifecycle.state.failed": "failed",
  "tenant.connection.lifecycle.state.failed_retryable": "waiting to retry",
  "tenant.connection.lifecycle.state.paused": "paused",
  "tenant.connection.lifecycle.state.provisioning": "preparing",
  "tenant.connection.lifecycle.state.queued": "waiting",
  "tenant.connection.lifecycle.state.revoked": "disconnected",
  "tenant.connection.lifecycle.state.running": "in progress",
  "tenant.connection.lifecycle.state.working": "connected",
  "tenant.connection.next.check": "Check status now",
  "tenant.connection.next.authorize": "Authorize this number",
  "tenant.connection.next.metaAccess": "Review Meta access",
  "tenant.connection.lifecycle.syncUnavailable":
    "You can refresh groups here only if the automatic refresh fails.",
  "tenant.connection.loadingLatestState": "Loading…",
  "tenant.connection.loadingState": "Loading the number",
  "tenant.connection.loadingStateBody": "This takes a moment.",
  "tenant.connection.method.linkedDevice": "WhatsApp on a phone",
  "tenant.connection.method.official": "Official WhatsApp",
  "tenant.connection.mode.compatibility": "Compatibility",
  "tenant.connection.mode.recommended": "Standard",
  "tenant.connection.notReported": "Not reported",
  "tenant.connection.numberPending": "No number yet",
  "tenant.connection.metaCredential.body":
    "Replace an expired token. The number stays as it is.",
  "tenant.connection.metaCredential.error":
    "The access token could not be replaced.",
  "tenant.connection.metaCredential.errorTitle":
    "Access token was not replaced",
  "tenant.connection.metaCredential.help":
    "Paste a current token from Meta. It is kept in a secure store, not in this browser or our database, and never shown again.",
  "tenant.connection.metaCredential.label": "Access token",
  "tenant.connection.metaCredential.readOnly":
    "Only an owner or administrator can replace this token.",
  "tenant.connection.metaCredential.replace": "Replace access token",
  "tenant.connection.metaCredential.replacing": "Replacing access token…",
  "tenant.connection.metaCredential.success":
    "Access token replaced. New messages use it now.",
  "tenant.connection.metaCredential.title": "Meta access",
  "tenant.connection.officialGroups.approvalRequired": "Approve each request",
  "tenant.connection.officialGroups.autoApprove": "Approve automatically",
  "tenant.connection.officialGroups.body":
    "Create an official WhatsApp group with this number.",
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
    "The group could not be requested.",
  "tenant.connection.officialGroups.errors.eligibility":
    "We could not check if this number can create groups.",
  "tenant.connection.officialGroups.existingAccepted":
    "This group was already requested.",
  "tenant.connection.officialGroups.inviteOnly": "People join by invitation",
  "tenant.connection.officialGroups.joinApproval": "Join requests",
  "tenant.connection.officialGroups.maxParticipants": "Up to {count} people",
  "tenant.connection.officialGroups.newAccepted": "Group requested.",
  "tenant.connection.officialGroups.readOnly":
    "You can see this but not create groups.",
  "tenant.connection.officialGroups.recheck": "Check again",
  "tenant.connection.officialGroups.requestFailedTitle":
    "The group was not requested",
  "tenant.connection.officialGroups.requesting": "Requesting…",
  "tenant.connection.officialGroups.requirements":
    "Check the name and how people join before you create the group.",
  "tenant.connection.officialGroups.subject": "Group name",
  "tenant.connection.officialGroups.subjectRequired": "Enter a group name.",
  "tenant.connection.officialGroups.subjectPlaceholder":
    "Customer support group",
  "tenant.connection.officialGroups.title": "Official WhatsApp groups",
  "tenant.connection.officialGroups.unavailableBody":
    "This number cannot create official groups now.",
  "tenant.connection.officialGroups.unavailableTitle":
    "Official groups unavailable",
  "tenant.connection.officialGroups.unsupportedNumbers":
    "Some number types may not be supported",
  "tenant.connection.officialGroups.unverifiedBody":
    "{message} You cannot create a group until this is confirmed.",
  "tenant.connection.officialGroups.unverifiedTitle": "Not checked yet",
  "tenant.connection.officialGroups.verifying": "Checking…",
  "tenant.connection.officialGroups.waitForConnection":
    "Connect this number first.",
  "tenant.connection.optional": "(optional)",
  "tenant.connection.protected": "Protected",
  "tenant.connection.reauthenticate": "Sign in again",
  "tenant.connection.refreshFailedStatePreserved":
    "{message} You see the last known status.",
  "tenant.connection.requestFailedTitle": "This change is not confirmed",
  "tenant.connection.retryRefresh": "Try again",
  "tenant.connection.seconds": "{count} seconds",
  "tenant.connection.sessionExpiredStatePreserved":
    "You were signed out. You see the last known status.",
  "tenant.connection.backToConnections": "Back to numbers",
  "tenant.connection.notFoundTitle": "This number was not found",
  "tenant.connection.notFoundBody":
    "It may have been removed, or it may belong to another workspace.",
  "tenant.connection.signInAgain": "Sign in again",
  "tenant.connection.unavailable": "This number is not available",
  "tenant.group.allConnections": "All numbers",
  "tenant.group.automationNamed": "Automation for {name}",
  "tenant.group.bulk.actionsLabel": "Selected group actions",
  "tenant.group.bulk.activateBody":
    "New messages in these groups can open cases.",
  "tenant.group.bulk.activateSelected": "Turn on",
  "tenant.group.bulk.activateSelectedOpen": "Turn on",
  "tenant.group.bulk.activateTitle": "Turn on {count} groups?",
  "tenant.group.bulk.activateTitle.one": "Turn on {count} group?",
  "tenant.group.bulk.activated": "Turned on {count} groups.",
  "tenant.group.bulk.activated.one": "Turned on {count} group.",
  "tenant.group.bulk.cancelLabel": "Close group confirmation",
  "tenant.group.bulk.clear": "Clear selection",
  "tenant.group.bulk.dismissLabel": "Dismiss group update",
  "tenant.group.bulk.error": "The selected groups could not be updated.",
  "tenant.group.bulk.more": "{count} more",
  "tenant.group.bulk.notReady":
    "Some of these groups are not ready to turn on.",
  "tenant.group.bulk.limit": "Choose up to {count} groups at a time.",
  "tenant.group.bulk.partial": "Updated {succeeded}; {failed} failed.",
  "tenant.group.bulk.pauseBody":
    "New messages in these groups no longer open cases.",
  "tenant.group.bulk.pauseSelected": "Turn off",
  "tenant.group.bulk.pauseSelectedOpen": "Turn off",
  "tenant.group.bulk.pauseTitle": "Turn off {count} groups?",
  "tenant.group.bulk.pauseTitle.one": "Turn off {count} group?",
  "tenant.group.bulk.paused": "Turned off {count} groups.",
  "tenant.group.bulk.paused.one": "Turned off {count} group.",
  "tenant.group.bulk.selected": "{count} selected",
  "tenant.group.bulk.selectionSummary": "{active} on · {paused} off",
  "tenant.group.bulk.updating": "Updating…",
  "tenant.group.columns.actions": "Actions",
  "tenant.group.columns.active": "Status",
  "tenant.group.columns.destination": "Team",
  "tenant.group.columns.group": "Group",
  "tenant.group.membersUnavailable": "Count not available from WhatsApp",
  "tenant.group.columns.rule": "Opens a case for",
  "tenant.group.configuration.blockers.acknowledgement":
    "Write the message to the group.",
  "tenant.group.configuration.blockers.agentPrefix":
    "Add the label shown before agent replies.",
  "tenant.group.configuration.blockers.afterHoursDestinationUnavailable":
    "The team for closed hours is not available.",
  "tenant.group.configuration.blockers.calendar": "Choose a schedule.",
  "tenant.group.configuration.blockers.calendarUnavailable":
    "The chosen schedule is not available.",
  "tenant.group.configuration.blockers.caseWorkspace":
    "The help desk is not ready.",
  "tenant.group.configuration.blockers.connection":
    "The number is not connected.",
  "tenant.group.configuration.blockers.configuration": "Finish the setup first.",
  "tenant.group.configuration.blockers.destination": "Choose a team.",
  "tenant.group.configuration.blockers.destinationDenied":
    "The chosen team cannot get new cases.",
  "tenant.group.configuration.blockers.destinationUnavailable":
    "The chosen team is not available.",
  "tenant.group.configuration.blockers.fixedOwner": "Choose a person.",
  "tenant.group.configuration.blockers.identifierLimit":
    "References in one message must be between {min} and {max}.",
  "tenant.group.configuration.blockers.name": "Give the group a name.",
  "tenant.group.configuration.blockers.noTriggers": "Nothing is turned on in this rule.",
  "tenant.group.configuration.blockers.ownerUnavailable":
    "The chosen person is not in this team.",
  "tenant.group.configuration.blockers.pendingOperation":
    "Wait until the change to the number finishes.",
  "tenant.group.configuration.blockers.readinessUnavailable":
    "We could not check if the group is ready.",
  "tenant.group.configuration.blockers.retention":
    "Days to keep messages must be between {min} and {max}.",
  "tenant.group.configuration.blockers.routingLoading":
    "Teams and hours are still loading.",
  "tenant.group.configuration.blockers.routingUnverified":
    "Teams and hours could not be checked.",
  "tenant.group.configuration.blockers.ruleInactive": "This rule is not in use yet.",
  "tenant.group.configuration.blockers.ruleReadiness":
    "The rule could not be checked.",
  "tenant.group.configuration.blockers.ruleSet": "Choose a rule.",
  "tenant.group.configuration.blockers.ruleUnavailable":
    "The chosen rule is not available.",
  "tenant.group.configuration.blockers.servicePolicyUnavailable":
    "The chosen reply target is not available.",
  "tenant.group.configuration.blockers.session":
    "The number is not linked to WhatsApp.",
  "tenant.group.configuration.blockers.syncStale":
    "Refresh the groups on this number first.",
  "tenant.group.configuration.blockers.webhook":
    "This number does not receive messages now.",
  "tenant.group.configuration.blockers.worker": "The number is still starting.",
  "tenant.group.configuration.context.name": "Name in WasalX",
  "tenant.group.configuration.context.ruleOption":
    "{name} · Version {version} · {state}",
  "tenant.group.configuration.context.ruleSet": "Rule",
  "tenant.group.configuration.context.selectRuleSet": "Choose a rule",
  "tenant.group.configuration.context.sourceName": "WhatsApp name: {name}",
  "tenant.group.configuration.context.state": "Status",
  "tenant.group.configuration.defaultAcknowledgement":
    "Thanks, we got your message. Our team will reply soon.",
  "tenant.group.configuration.defaultAgentPrefix": "Agent",
  "tenant.group.configuration.discard.body":
    "Your changes to this group have not been saved.",
  "tenant.group.configuration.discard.confirm": "Discard changes",
  "tenant.group.configuration.discard.keepEditing": "Keep editing",
  "tenant.group.configuration.discard.title": "Discard unsaved changes?",
  "tenant.group.configuration.errors.load": "The group could not be loaded.",
  "tenant.group.configuration.errors.routingLoad":
    "Teams and hours could not be loaded.",
  "tenant.group.configuration.errors.save": "The group could not be saved.",
  "tenant.group.configuration.footer.clean": "No unsaved changes",
  "tenant.group.configuration.footer.save": "Save",
  "tenant.group.configuration.footer.saveActivate": "Save and turn on",
  "tenant.group.configuration.footer.saved": "Saved",
  "tenant.group.configuration.footer.saving": "Saving…",
  "tenant.group.configuration.footer.unsaved": "Unsaved changes",
  "tenant.group.configuration.loading": "Loading group…",
  "tenant.group.configuration.loadingDescription": "Loading group details…",
  "tenant.group.configuration.messages.acknowledgement": "Message",
  "tenant.group.configuration.messages.acknowledgementHelp": "Sent when a case opens.",
  "tenant.group.configuration.messages.agentIdentityFooter":
    "Below the message",
  "tenant.group.configuration.messages.agentIdentityHeader":
    "Above the message",
  "tenant.group.configuration.messages.agentIdentityOff":
    "Do not add an agent label",
  "tenant.group.configuration.messages.agentIdentityPlacement": "Where the name appears",
  "tenant.group.configuration.messages.agentPrefix": "Word before the name",
  "tenant.group.configuration.messages.preview": "WhatsApp preview",
  "tenant.group.configuration.messages.previewAgent": "Layla",
  "tenant.group.configuration.messages.previewMessage": "Your request is ready.",
  "tenant.group.configuration.messages.maxIdentifiers": "Most references in one message",
  "tenant.group.configuration.messages.mediaBody": "Files from this group are added to its cases.",
  "tenant.group.configuration.messages.mediaTitle": "Accept files",
  "tenant.group.configuration.messages.retentionDays": "Keep case messages for (days)",
  "tenant.group.configuration.noRuleSets":
    "No rules yet. Publish a rule first.",
  "tenant.group.configuration.notFoundBody":
    "It may have been removed, or it may belong to another workspace.",
  "tenant.group.configuration.notFoundTitle": "Group not found",
  "tenant.group.configuration.back": "Back to groups",
  "tenant.group.configuration.readOnlyBody":
    " You can look but not change anything.",
  "tenant.group.configuration.readOnlyTitle": "Read-only.",
  "tenant.group.configuration.readiness.blockedBody": "Finish these before turning the group on:",
  "tenant.group.configuration.readiness.blockedTitle": "Not ready yet",
  "tenant.group.configuration.readiness.activeRefreshTitle":
    "Fix these before you save",
  "tenant.group.configuration.readiness.activeRefreshBody":
    "The group stays on.",
  "tenant.group.configuration.readiness.readyBody":
    "Turning the group on sends nothing.",
  "tenant.group.configuration.readiness.readyTitle": "Ready",
  "tenant.group.configuration.routing.alwaysActive": "Always open",
  "tenant.group.configuration.routing.assignment": "Owner",
  "tenant.group.configuration.routing.assignmentAutomatic": "Anyone on the team",
  "tenant.group.configuration.routing.assignmentFixed": "Always the same person",
  "tenant.group.configuration.routing.assignmentUnassigned": "Nobody yet",
  "tenant.group.configuration.routing.availableForCases": "Can get cases",
  "tenant.group.configuration.routing.afterHoursAcknowledgement": "Reply automatically",
  "tenant.group.configuration.routing.afterHoursDestination": "Send new cases to",
  "tenant.group.configuration.routing.afterHoursHelp": "Used only outside working hours. Leave both empty to change nothing.",
  "tenant.group.configuration.routing.businessHours": "Working hours",
  "tenant.group.configuration.routing.calendar": "Schedule",
  "tenant.group.configuration.routing.cannotCreateCases":
    "Cannot get new cases",
  "tenant.group.configuration.routing.destination": "Team",
  "tenant.group.configuration.routing.fixedOwner": "Person",
  "tenant.group.configuration.routing.followCalendar": "Follow a schedule",
  "tenant.group.configuration.routing.loading": "Loading teams…",
  "tenant.group.configuration.routing.ownerAvailable": "In this team",
  "tenant.group.configuration.routing.priority": "Priority",
  "tenant.group.configuration.routing.priorityHigh": "High",
  "tenant.group.configuration.routing.priorityLow": "Low",
  "tenant.group.configuration.routing.priorityNormal": "Normal",
  "tenant.group.configuration.routing.searchCalendars": "Choose a schedule",
  "tenant.group.configuration.routing.searchMembers": "Choose a person",
  "tenant.group.configuration.routing.searchPolicies": "Choose a target",
  "tenant.group.configuration.routing.searchTeams": "Choose a team",
  "tenant.group.configuration.routing.selectionPreserved":
    "Your choices stay as they are.",
  "tenant.group.configuration.routing.servicePolicy": "Target",
  "tenant.group.configuration.routing.unavailable": "Teams could not be loaded",
  "tenant.group.configuration.routing.workspaceTimezone": "Workspace time zone",
  "tenant.group.configuration.ruleOptionsUnavailable":
    "Rules could not be loaded. Your choice stays as it is.",
  "tenant.group.configuration.saveFailedTitle": "The group was not saved",
  "tenant.group.configuration.saved": "Group saved.",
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
  "tenant.group.invite.unconfirmed": "We do not know if the link was replaced.",
  "tenant.group.invite.checkReset": "Check the last reset",
  "tenant.group.invite.reconcileTitle": "Check the last reset?",
  "tenant.group.invite.reconcileBody":
    "If the link was replaced, you get the new one. If not, it is replaced now.",
  "tenant.group.invite.getting": "Getting the current invite link…",
  "tenant.group.invite.replacing": "Replacing the link…",
  "tenant.group.invite.copying": "Copying invite link…",
  "tenant.group.configuration.title": "Group settings",
  "tenant.group.configuration.unavailable": "This group is not available",
  "tenant.group.history.access.add": "Add access",
  "tenant.group.history.access.empty": "No one has been added yet.",
  "tenant.group.history.access.granted": "Group history access added.",
  "tenant.group.history.access.help":
    "People who see the group’s cases do not see its history unless you add them.",
  "tenant.group.history.access.member": "Person",
  "tenant.group.history.access.revoked": "Group history access removed.",
  "tenant.group.history.access.saveFirst": "Save your changes before changing access.",
  "tenant.group.history.access.searchMembers": "Search people",
  "tenant.group.history.access.searchTeams": "Search teams",
  "tenant.group.history.access.team": "Team",
  "tenant.group.history.access.title": "Who can read",
  "tenant.group.history.access.type": "Give access to",
  "tenant.group.history.access.unknownMember": "Person not available",
  "tenant.group.history.access.unknownTeam": "Team not available",
  "tenant.group.history.access.updating": "Updating…",
  "tenant.group.history.captureBody": "Starts when you save. Earlier messages are never imported.",
  "tenant.group.history.captureTitle": "Keep new messages",
  "tenant.group.history.errors.access":
    "Group history access could not be updated.",
  "tenant.group.history.errors.load":
    "Group history settings could not be loaded.",
  "tenant.group.history.errors.save":
    "Group history settings could not be saved.",
  "tenant.group.history.loading": "Loading group history settings…",
  "tenant.group.history.notStarted": "History has not started.",
  "tenant.group.history.retention": "Keep messages for (days)",
  "tenant.group.history.retentionHelp":
    "Older messages are deleted, except data protected from deletion.",
  "tenant.group.history.saved": "History saved.",
  "tenant.group.history.started": "History started {time}",
  "tenant.group.history.title": "History",
  "tenant.group.history.visibility": "Readers",
  "tenant.group.history.visibilityAll": "Everyone in support",
  "tenant.group.history.visibilityRestricted": "Chosen teams and people",
  "tenant.group.history.workspaceDisabled":
    "Turn on group history in Settings first.",
  "tenant.group.configureNamed": "Settings for {name}",
  "tenant.group.empty.noMatchBody": "Try another search or filter.",
  "tenant.group.empty.noMatchTitle": "No matching groups",
  "tenant.group.empty.noneBody":
    "Add your number to a group in WhatsApp and it appears here.",
  "tenant.group.empty.noneTitle": "No groups yet",
  "tenant.group.filterByConnection": "Filter groups by number",
  "tenant.group.routing.available": "Available",
  "tenant.group.routing.clear": "Clear {field}",
  "tenant.group.routing.noMatches": "No matching options",
  "tenant.group.routing.optional": "(optional)",
  "tenant.group.routing.options": "{field} options",
  "tenant.group.routing.unavailableSelection":
    "The saved team is not available",
  "tenant.group.search": "Search groups",
  "tenant.group.loadOlder": "Load more groups",
  "tenant.group.loadingOlder": "Loading more groups…",
  "tenant.group.selection.clearVisible": "Clear all visible groups",
  "tenant.group.selection.selectNamed": "Select {name}",
  "tenant.group.selection.selectVisible": "Select all visible groups",
  "tenant.group.state.active": "On",
  "tenant.group.state.paused": "Off",
  "tenant.group.viewNamed": "View {name}",
  "tenant.group.configuration.messages.workflowManaged":
    "Set under Automation, in Case rules.",
  "tenant.metaSignup.scopeChanged": "This setup no longer matches the selected number. Close it and open the number again.",
  "tenant.metaSignup.reconnect.unavailable":
    "Access cannot be renewed here. Ask an administrator to check the number.",
  "tenant.metaSignup.reconnect.sdkUnavailable": "Meta could not load. Check your network and browser settings, then open this number again.",
  "tenant.metaSignup.reconnect.title": "Renew Meta access",
  "tenant.metaSignup.reconnect.waiting":
    "Another change to this number is still running. Wait for it to finish. You can still check a renewal that already started.",
  "tenant.metaSignup.reconnect.finishChanges": "Finish or discard your open changes before you renew access.",
  "tenant.metaSignup.reconnect.target": "Number:",
  "tenant.metaSignup.reconnect.body":
    "The Meta account stays the same and the number stays paused. No messages start and no bot changes.",
  "tenant.metaSignup.reconnect.billing": "Billing stays as it is. Renewing does not confirm who pays, the payment method or who owns the account.",
  "tenant.metaSignup.reconnect.open": "Renew access with Meta",
  "tenant.metaSignup.reconnect.prepare": "Prepare access renewal",
  "tenant.metaSignup.reconnect.choose":
    "Confirm the existing account and number",
  "tenant.metaSignup.reconnect.select": "Renew access and keep paused",
  "tenant.metaSignup.reconnect.back": "Back to the number",
  "tenant.metaSignup.reconnect.status.SELECTION_REQUIRED": "Access confirmed. Choose the same account and number to renew.",
  "tenant.metaSignup.reconnect.status.PROVISIONING":
    "Saving the new access. The number stays paused…",
  "tenant.metaSignup.reconnect.status.COMPLETED":
    "Access renewed. The number is still paused. Sending, receiving and payment have not been checked.",
  "tenant.metaSignup.reconnect.status.UNCONFIRMED": "The renewal is not confirmed. Check the saved status before you change anything else.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_TARGET_CHANGED":
    "The number changed during the renewal. Check it, then start again.",
  "tenant.metaSignup.reason.META_SIGNUP_RECONNECT_PAUSE_REQUIRED":
    "Pause this number and wait for running changes to finish before you renew access.",
  "tenant.metaSignup.title": "Connect with Meta",
  "tenant.metaSignup.ownership": "Use a Meta account and number you are allowed to manage.",
  "tenant.metaSignup.billing": "You manage payment directly with Meta. WasalX has not checked the payment method or who actually pays.",
  "tenant.metaSignup.loading": "Checking setup…",
  "tenant.metaSignup.sdkUnavailable":
    "Meta could not load. Check your network and browser settings, then reload this page. You can also set up by hand.",
  "tenant.metaSignup.unavailable":
    "Setup with Meta is not available here yet. You can set up by hand.",
  "tenant.metaSignup.configurationChanged": "The setup changed. Cancel it, reload the page, then start again.",
  "tenant.metaSignup.expired": "This sign-in expired. Cancel it and start again.",
  "tenant.metaSignup.checking": "Checking what was saved. Do not repeat the sign-in or the number registration.",
  "tenant.metaSignup.resumeAuthorization": "The Meta window for this setup is gone. Cancel this setup, then start a new one.",
  "tenant.metaSignup.popupIncomplete": "Meta did not finish. Cancel this setup before you start again. If no window opened, allow pop-ups.",
  "tenant.metaSignup.waiting": "Finish the steps in the Meta window. If it did not open, allow pop-ups or cancel this setup. Closing the window does not finish the setup.",
  "tenant.metaSignup.choose": "Choose the number to connect",
  "tenant.metaSignup.pin": "Six-digit registration PIN",
  "tenant.metaSignup.pinHelp": "Choose a six-digit PIN to register this number with Meta. It is sent securely and never shown again.",
  "tenant.metaSignup.pinResumeHelp": "WasalX uses the details already saved. If the saved PIN is unavailable, enter the same six-digit PIN you chose earlier. Do not choose a new one.",
  "tenant.metaSignup.resumeSelect": "Resume setup",
  "tenant.metaSignup.workflow":
    "Open the number to check it, then choose its bot in Automation. No bot was turned on.",
  "tenant.metaSignup.prepare": "Prepare Meta setup",
  "tenant.metaSignup.preparing": "Preparing…",
  "tenant.metaSignup.connect": "Continue with Meta",
  "tenant.metaSignup.select": "Connect selected number",
  "tenant.metaSignup.view": "Open number",
  "tenant.metaSignup.discover": "Check available numbers",
  "tenant.metaSignup.cancel": "Cancel this setup",
  "tenant.metaSignup.refresh": "Check saved status",
  "tenant.metaSignup.manual": "Set up by hand",
  "tenant.metaSignup.readiness.authorization": "Meta access",
  "tenant.metaSignup.readiness.number": "Number registration",
  "tenant.metaSignup.readiness.subscription": "Receiving messages",
  "tenant.metaSignup.readiness.messaging": "Sending messages",
  "tenant.metaSignup.readiness.payment": "Meta payment",
  "tenant.metaSignup.value.PENDING": "Waiting",
  "tenant.metaSignup.value.VERIFIED": "Verified",
  "tenant.metaSignup.value.FAILED": "Needs attention",
  "tenant.metaSignup.value.UNKNOWN": "Not verified",
  "tenant.metaSignup.value.REGISTRATION_REQUIRED": "Registration needed",
  "tenant.metaSignup.value.REGISTERED": "Registered",
  "tenant.metaSignup.value.CONFIRMED": "Confirmed",
  "tenant.metaSignup.value.AVAILABLE": "Available",
  "tenant.metaSignup.value.LIMITED": "Limited",
  "tenant.metaSignup.value.BLOCKED": "Unavailable",
  "tenant.metaSignup.value.MANAGED_IN_META": "Managed in Meta",
  "tenant.metaSignup.value.ACTION_REQUIRED": "Action needed in Meta",
  "tenant.metaSignup.status.AWAITING_AUTHORIZATION": "Ready. Continue with Meta to give access.",
  "tenant.metaSignup.status.EXCHANGING": "Checking with Meta…",
  "tenant.metaSignup.status.OUTCOME_UNKNOWN": "The result is not confirmed. Nothing is repeated automatically.",
  "tenant.metaSignup.status.SELECTION_REQUIRED": "Meta access confirmed. Choose the number to connect.",
  "tenant.metaSignup.status.NUMBER_REQUIRED": "Access saved. A verified business number is still needed.",
  "tenant.metaSignup.status.ACTION_REQUIRED": "One more step is needed before you continue.",
  "tenant.metaSignup.status.PROVISIONING": "Setting up the number…",
  "tenant.metaSignup.status.COMPLETED": "Setup finished. Check the items below.",
  "tenant.metaSignup.status.FAILED": "Setup did not finish. Read the note before you start again.",
  "tenant.metaSignup.status.CANCELLED": "Setup cancelled. Nothing was removed from Meta.",
  "tenant.metaSignup.status.EXPIRED": "This setup expired. Start a new one to continue.",
  "tenant.metaSignup.reason.META_SIGNUP_NOT_CONFIGURED":
    "Setup with Meta is not ready here. Ask your administrator, or set up by hand.",
  "tenant.metaSignup.reason.META_SIGNUP_EXPIRED": "Start again to continue.",
  "tenant.metaSignup.reason.META_SIGNUP_CONSUMED":
    "This sign-in was already used. Check its saved status.",
  "tenant.metaSignup.reason.META_SIGNUP_STATE_INVALID":
    "The saved setup changed. Check its current status before continuing.",
  "tenant.metaSignup.reason.META_SIGNUP_REVISION_CONFLICT":
    "Another update changed this setup. Check its current status.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_REJECTED":
    "Meta did not accept the sign-in. Fix the problem at Meta, then start again.",
  "tenant.metaSignup.reason.META_SIGNUP_EXCHANGE_UNKNOWN":
    "We could not confirm the sign-in. Ask your administrator before you start again.",
  "tenant.metaSignup.reason.META_SIGNUP_CREDENTIAL_UNAVAILABLE":
    "Secure access is unavailable. Contact your administrator.",
  "tenant.metaSignup.recovery.checkNumbers": "Saved access is not available. Check available numbers first. If that is interrupted, check the saved status before you try again. If access is still missing, contact your administrator. To stop, cancel this setup when that button appears.",
  "tenant.metaSignup.recovery.checkStatus": "Saved access is not available. Check the saved status for the latest result. If access is still missing, contact your administrator. To stop, cancel this setup when that button appears.",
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
    "This number uses the WhatsApp Business app. Choose that option at the start.",
  "tenant.metaSignup.reason.META_SIGNUP_EXISTING_NUMBER_REVIEW":
    "This number already has an existing setup. Review access or migration before making changes.",
  "tenant.metaSignup.reason.META_SIGNUP_ASSET_CONFLICT":
    "This number cannot be connected here. Ask your administrator to check where it is used now.",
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
  "tenant.metaCoexistence.signup.variant": "How do you use the number today?",
  "tenant.metaCoexistence.signup.STANDARD": "It is a new number",
  "tenant.metaCoexistence.signup.BUSINESS_APP": "In the WhatsApp Business app",
  "tenant.metaCoexistence.signup.eligibility":
    "Use WhatsApp Business app version 2.24.17 or later. Meta checks that the number can be used. You do not need a PIN.",
  "tenant.metaCoexistence.signup.devices":
    "You may need to link some of your other devices again, and some will not work. If a device cannot send, use the main phone. You can send up to 20 messages a second.",
  "tenant.metaCoexistence.signup.oneShot":
    "Contacts and history can be asked for only once, during setup. Meta may still refuse. You can stop later, and what already arrived stays.",
  "tenant.metaCoexistence.signup.consent": "Choose what WasalX may receive",
  "tenant.metaCoexistence.signup.history": "Conversation history (optional)",
  "tenant.metaCoexistence.signup.contacts": "Contacts from the app (optional)",
  "tenant.metaCoexistence.signup.echoes":
    "Messages you send from the app also appear in WasalX (required)",
  "tenant.metaCoexistence.signup.allowed": "Allowed for this setup",
  "tenant.metaCoexistence.signup.notAllowed": "Not allowed for this setup",
  "tenant.metaCoexistence.title": "From the WhatsApp Business app",
  "tenant.metaCoexistence.intro": "Contacts and messages from the app are for reading only. They do not start bots or prove who a customer is.",
  "tenant.metaCoexistence.unknown": "Unknown",
  "tenant.metaCoexistence.notObserved": "Nothing received yet",
  "tenant.metaCoexistence.checkSaved": "The stop request is not confirmed. Refresh the status before you change anything else.",
  "tenant.metaCoexistence.contactsRequest": "Contacts request",
  "tenant.metaCoexistence.historyRequest": "History request",
  "tenant.metaCoexistence.observation": "Conversation history",
  "tenant.metaCoexistence.captureOn": "Receiving",
  "tenant.metaCoexistence.captureOff": "Stopped",
  "tenant.metaCoexistence.contactsCount": "Contacts",
  "tenant.metaCoexistence.messagesCount": "Messages",
  "tenant.metaCoexistence.chunksCount": "Parts received",
  "tenant.metaCoexistence.lastActivity": "Last received",
  "tenant.metaCoexistence.countsHelp": "These counts are what reached WasalX, not a total from Meta. Missing updates do not mean the import is finished or empty.",
  "tenant.metaCoexistence.providerProgress": "Meta reports {value}%. Even 100% does not prove that everything reached WasalX.",
  "tenant.metaCoexistence.windowObserved": "Meta sent a setup time. It does not restart an earlier request or allow a new import.",
  "tenant.metaCoexistence.windowUnknown": "Meta has not confirmed when setup started, so a new import is not assumed.",
  "tenant.metaCoexistence.hold.STOPPED": "New data is stopped. Saved data follows your privacy settings.",
  "tenant.metaCoexistence.hold.REVIEW_REQUIRED": "Some received data needs a check. Nothing is imported again automatically.",
  "tenant.metaCoexistence.hold.MEDIA_UNAVAILABLE": "Some media is not available. Messages show a note instead.",
  "tenant.metaCoexistence.stopConfirm":
    "Stop receiving history, contacts and app messages for this number",
  "tenant.metaCoexistence.stopHelp": "Messages keep working and saved data is not deleted. You cannot turn this back on from this screen.",
  "tenant.metaCoexistence.stop": "Stop receiving",
  "tenant.metaCoexistence.stopping": "Stopping…",
  "tenant.metaCoexistence.refresh": "Refresh status",
  "tenant.metaCoexistence.view": "View received conversations",
  "tenant.metaCoexistence.loading": "Loading…",
  "tenant.metaCoexistence.conversations": "Received conversations",
  "tenant.metaCoexistence.removed": "Removed from the app's contacts",
  "tenant.metaCoexistence.emptyContacts":
    "No contacts or conversations yet. More may still arrive.",
  "tenant.metaCoexistence.more": "Load more",
  "tenant.metaCoexistence.readOnly":
    "Read only. Nothing here sends a reply, starts a bot, closes a case or gives permission to contact someone.",
  "tenant.metaCoexistence.back": "Back to received conversations",
  "tenant.metaCoexistence.emptyMessages": "No saved messages in this conversation.",
  "tenant.metaCoexistence.mediaPlaceholder": "A file was sent. It cannot be opened here.",
  "tenant.metaCoexistence.noText": "Message without text",
  "tenant.metaCoexistence.direction.INBOUND": "Customer message",
  "tenant.metaCoexistence.direction.OUTBOUND": "Business message",
  "tenant.metaCoexistence.source.LIVE": "Conversation in WasalX",
  "tenant.metaCoexistence.source.HISTORY": "Imported history",
  "tenant.metaCoexistence.source.ECHO": "Sent from Business app",
  "tenant.metaCoexistence.request.NOT_REQUESTED": "Not requested",
  "tenant.metaCoexistence.request.QUEUED":
    "Waiting. Meta has not accepted it yet",
  "tenant.metaCoexistence.request.CLAIMED": "Started. Not confirmed yet",
  "tenant.metaCoexistence.request.ACCEPTED":
    "Meta accepted it. The import may still be running",
  "tenant.metaCoexistence.request.REJECTED":
    "Meta refused it. It is not sent again",
  "tenant.metaCoexistence.request.UNKNOWN":
    "Result not known. It is not sent again",
  "tenant.metaCoexistence.request.EXPIRED": "The time to ask has passed",
  "tenant.metaCoexistence.request.STOPPED": "Stopped",
  "tenant.metaCoexistence.request.HELD_CONTACTS_UNKNOWN":
    "On hold until the contacts request is confirmed",
  "tenant.metaCoexistence.observation.WAITING": "Waiting",
  "tenant.metaCoexistence.observation.RECEIVING": "Receiving history",
  "tenant.metaCoexistence.observation.PROVIDER_FINISHED": "Meta says it is finished",
  "tenant.metaCoexistence.observation.DECLINED": "Sharing was declined",
  "tenant.metaCoexistence.observation.PARTIAL": "Incomplete, needs a check",
  "tenant.connection.accountPreview.execution.terms.title":
    "WasalX billing terms",
  "tenant.connection.accountPreview.execution.terms.version": "Terms version",
  "tenant.connection.accountPreview.execution.terms.accept":
    "I accept these terms for this change.",
  "tenant.connection.accountPreview.execution.terms.unavailable":
    "The terms cannot be shown, so this change cannot start yet.",
  "tenant.connection.accountPreview.execution.title": "Make the change",
  "tenant.connection.accountPreview.execution.resolve": "Check this request",
  "tenant.connection.accountPreview.execution.resolveHelp": "This finds the original result, or cancels the request if it never started. It does not repeat a Meta action or cancel one already running.",
  "tenant.connection.accountPreview.execution.boundary":
    "Each step is a separate request. The payer shown is what you asked for, not proof of who pays. History is kept, and numbers stay paused after the change.",
  "tenant.connection.accountPreview.execution.impact":
    "Numbers that change: {count}.",
  "tenant.connection.accountPreview.execution.providerStatus": "Last status at Meta",
  "tenant.connection.accountPreview.execution.observedAt": "Checked",
  "tenant.connection.accountPreview.execution.history": "Earlier requests",
  "tenant.connection.accountPreview.execution.heldRequest": "A request may still be running. Check its result before the next step. It is never sent again automatically.",
  "tenant.connection.accountPreview.execution.storageUnavailable": "This browser cannot safely keep the request, so nothing can be sent. Allow session storage, then check the saved status.",
  "tenant.connection.accountPreview.execution.action.initiate":
    "Start account change",
  "tenant.connection.accountPreview.execution.action.complete":
    "Complete change in Meta",
  "tenant.connection.accountPreview.execution.action.observe":
    "Check Meta status",
  "tenant.connection.accountPreview.execution.action.reconcile": "Finish in WasalX and keep paused",
  "tenant.connection.accountPreview.execution.confirm.initiate":
    "Start the change from {from} to {to} for {count} numbers? Who should pay: {mode}. Meta may copy the account and take the payment step that was approved separately. Stop sending through the earlier provider first. History stays.",
  "tenant.connection.accountPreview.execution.confirm.complete":
    "Finish the change to {to} at Meta for {count} numbers? Meta is checked again first. You then finish it in WasalX, and the numbers stay paused.",
  "tenant.connection.accountPreview.execution.state.UNPREPARED": "The change has not started.",
  "tenant.connection.accountPreview.execution.state.RESERVED": "The account is reserved while the request is checked.",
  "tenant.connection.accountPreview.execution.state.INITIATED": "The change started. Check Meta for the next step.",
  "tenant.connection.accountPreview.execution.state.READY_TO_COMPLETE": "Ready. You can now ask Meta to complete the change.",
  "tenant.connection.accountPreview.execution.state.PROVIDER_COMPLETED": "Meta says the change is complete. You still need to finish it in WasalX.",
  "tenant.connection.accountPreview.execution.state.RECONCILED_PAUSED":
    "The change is finished in WasalX. The numbers stay paused. Check them before you turn them on.",
  "tenant.connection.accountPreview.execution.state.HELD": "The next steps are on hold until the items below are fixed.",
  "tenant.connection.accountPreview.execution.outcome.ATTEMPTED":
    "Request sent. Not confirmed yet",
  "tenant.connection.accountPreview.execution.outcome.SUCCEEDED":
    "Request accepted",
  "tenant.connection.accountPreview.execution.outcome.REJECTED":
    "Request rejected",
  "tenant.connection.accountPreview.execution.outcome.UNKNOWN":
    "Result not known. Do not send it again",
  "tenant.connection.accountPreview.execution.provider.INITIATED": "Started",
  "tenant.connection.accountPreview.execution.provider.ACCEPTED": "Accepted",
  "tenant.connection.accountPreview.execution.provider.IN_PROGRESS":
    "In progress",
  "tenant.connection.accountPreview.execution.provider.READY_TO_COMPLETE":
    "Ready to finish",
  "tenant.connection.accountPreview.execution.provider.COMPLETED": "Completed",
  "tenant.connection.accountPreview.execution.provider.FAILED":
    "Failed. Check the first result",
  "tenant.connection.accountPreview.execution.provider.FAILED_TO_COMPLETE":
    "Could not finish. Check the first result",
  "tenant.connection.accountPreview.execution.provider.REJECTED": "Rejected",
  "tenant.connection.accountPreview.execution.reason.PREREQUISITES_UNVERIFIED":
    "The account still needs a check.",
  "tenant.connection.accountPreview.execution.reason.AUTHORIZATION_EXPIRED":
    "The approval expired. Renew it to continue.",
  "tenant.connection.accountPreview.execution.reason.SCOPE_CHANGED":
    "The account or its numbers changed. Check them again.",
  "tenant.connection.accountPreview.execution.reason.IN_FLIGHT_EFFECTS":
    "Earlier changes are not finished. Wait for them first.",
  "tenant.connection.accountPreview.execution.reason.PROVIDER_OUTCOME_UNRESOLVED":
    "Meta has not confirmed the first request. Check its status. Do not send it again.",
  "tenant.connection.accountPreview.execution.reason.TARGET_PROOF_REQUIRED":
    "The new account still needs a check.",
  "tenant.connection.accountPreview.execution.reason.PAYMENT_ACTION_REQUIRED":
    "Payment is not set up or approved yet.",
  "tenant.connection.accountPreview.execution.reason.TEMPLATE_ACTION_REQUIRED":
    "The message templates need a check.",
  "tenant.connection.accountPreview.execution.reason.IDENTITY_ACTION_REQUIRED":
    "The account or number must be confirmed again.",
  "tenant.connection.accountPreview.execution.reason.RUNTIME_UNQUALIFIED":
    "This step is not ready at WasalX yet.",
  "tenant.connection.accountPreview.execution.reason.PRIVACY_HOLD":
    "A privacy request or protected data stops this change.",
  "tenant.connection.accountPreview.execution.reason.CURRENT_PERMISSION_REQUIRED":
    "An administrator must sign in again to do this.",
  "tenant.connection.accountPreview.execution.reason.STAGE_ALREADY_ATTEMPTED":
    "This step was already tried. Check its result. Do not repeat it.",
  "tenant.connection.accountPreview.execution.reason.UNKNOWN":
    "Something else needs a check. Look at the saved status or ask your administrator.",
  "tenant.metaActivation.title": "Turn on receiving",
  "tenant.metaActivation.scope":
    "Meta is checked first. The number, provider and payment do not change. Replies still need permission in each conversation.",
  "tenant.metaActivation.loading": "Loading…",
  "tenant.metaActivation.checking": "Checking the saved setup…",
  "tenant.metaActivation.completed": "The last check finished. Each conversation still follows its own permission.",
  "tenant.metaActivation.activate": "Check and turn on",
  "tenant.metaActivation.refresh": "Check saved status",
  "tenant.metaActivation.reason.NOT_APPLICABLE":
    "This number uses a different setup.",
  "tenant.metaActivation.reason.PAUSE_REQUIRED":
    "Pause this number before you check again.",
  "tenant.metaActivation.reason.SETUP_INCOMPLETE": "Finish the number and account setup first.",
  "tenant.metaActivation.reason.CONNECTION_BUSY":
    "Another change to this number must finish first.",
  "tenant.metaActivation.reason.PRIVACY_HOLD": "A privacy request must finish first.",
  "tenant.metaActivation.reason.LIFECYCLE_HOLD": "Fix the Meta account access first.",
  "tenant.metaActivation.reason.ROUTING_REVIEW_REQUIRED": "Ask your administrator to review who answers in WhatsApp.",
  "tenant.metaActivation.reason.CONTROL_UNRESOLVED": "A request about who controls a conversation is not settled yet.",
  "tenant.metaActivation.reason.FUNDING_REQUIRED": "Choose and check the payment settings first.",
  "tenant.metaActivation.reason.CREDENTIAL_REQUIRED": "Renew access to this number and account first.",
  "tenant.metaActivation.reason.READY_TO_CHECK": "Ready. Meta is checked before receiving turns on.",
  "tenant.metaSignup.readback.title": "Renew read access",
  "tenant.metaSignup.readback.body":
    "Renew permission to check this account change and finish it here. The number stays paused and its access is not replaced.",
  "tenant.metaSignup.readback.billing": "This does not approve completing the change, change who pays or turn on messages. Completing it needs its own approval.",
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
    "Case account matches this person’s role",
  "tenant.workspaceAccess.observation.DRIFT":
    "Case account does not match this person’s role. Check that it is active and has the right role. Nothing was changed.",
  "tenant.workspaceAccess.observation.UNAVAILABLE":
    "Case account could not be checked. Reload to try again. Access here has not changed.",
  "tenant.workspaceAccess.observation.UNVERIFIED":
    "Case account not checked yet.",
  "tenant.workspaceAccess.observation.checked": "Last checked: {time}",
  "tenant.quickJump.title": "Quick search",
  "tenant.quickJump.placeholder": "Go to a page or conversation",
  "tenant.quickJump.placeholderPages": "Go to a page",
  "tenant.quickJump.searchLabel": "Search",
  "tenant.quickJump.listLabel": "Results",
  "tenant.quickJump.group.views": "Pages",
  "tenant.quickJump.group.sections": "Settings",
  "tenant.quickJump.group.triage": "Needs attention",
  "tenant.quickJump.group.conversations": "Conversations",
  "tenant.quickJump.group.workspaces": "Workspaces",
  "tenant.quickJump.current": "Current",
  "tenant.quickJump.triage.attentionDeliveries": "Messages not sent",
  "tenant.quickJump.triage.attentionDeliveriesDescription":
    "Messages that failed or are not confirmed.",
  "tenant.quickJump.triage.reviewQueue": "Messages to check",
  "tenant.quickJump.triage.reviewQueueDescription":
    "Messages that wait for a decision.",
  "tenant.quickJump.switchWorkspaceDescription": "Switch to this workspace",
  "tenant.quickJump.emptyTitle": "Nothing found",
  "tenant.quickJump.emptyBody": "Try another word.",
  "tenant.quickJump.resultsCount": "{count} results",
  "tenant.quickJump.resultsCountOne": "1 result",
  "tenant.quickJump.closeLabel": "Close quick search",
  "tenant.audit.category.billing": "changed billing",
  "tenant.audit.category.release": "changed a release",
  "tenant.audit.category.account": "changed an account",
  "tenant.audit.category.platform": "changed a platform setting",
  "tenant.audit.category.developer": "changed developer access",
  "tenant.audit.category.notification": "changed notifications",
  "tenant.audit.category.template": "changed a message template",
} as const satisfies MessageDictionary;
