import type { MessageDictionary } from "../../translate.ts";

// Read directly by the public pages, so these strings never join the signed-in portal's catalogue.
export const englishPublicMessages = {
  "public.navigation.help": "Help",
  "public.navigation.status": "Service status",
  "public.navigation.terms": "Terms",
  "public.navigation.privacy": "Privacy",
  "public.navigation.requestAccess": "Request access",
  "public.navigation.footer": "Help and legal",
  "public.legal.effective": "In force from {date}",
  "public.legal.contents": "On this page",
  "public.help.title": "Help",
  "public.help.description": "Answers to common questions about WasalX.",
  "public.help.more": "Still need help?",
  "public.help.moreDetail":
    "If you already use WasalX, ask your workspace administrator first. They can see your team, numbers and permissions.",
  "public.help.contact": "Email us",
  "public.status.title": "Service status",
  "public.status.description": "Whether WasalX is working right now.",
  "public.status.overall.operational": "All services are working",
  "public.status.overall.degraded": "Some services are having problems",
  "public.status.overall.outage": "At least one service is not working",
  "public.status.overall.unknown": "We can’t check every service right now",
  "public.status.state.operational": "Working",
  "public.status.state.degraded": "Having problems",
  "public.status.state.outage": "Not working",
  "public.status.state.unknown": "Can’t check",
  "public.status.workspace": "Workspace",
  "public.status.workspaceDetail": "Conversations, tickets and settings",
  "public.status.signIn": "Sign-in",
  "public.status.signInDetail": "Signing in and staying signed in",
  "public.status.messaging": "WhatsApp groups",
  "public.status.messagingDetail": "Receiving and sending group messages",
  "public.status.checked": "Checked {time}",
  "public.status.refresh": "Check again",
  "public.status.note":
    "These results come from live checks, repeated at most every 30 seconds. They don’t cover problems inside WhatsApp or your own email provider.",
  "public.status.components": "Platform components",
  "public.status.incidents": "Current incidents",
  "public.status.maintenance": "Maintenance windows",
  "public.status.notices": "Platform notices",
  "public.request.title": "Request access",
  "public.request.description":
    "Tell us about your team. We set up each workspace ourselves, so we’ll email you to agree the next steps.",
  "public.request.fullName": "Your name",
  "public.request.email": "Work email",
  "public.request.organization": "Organization",
  "public.request.teamSize": "How many people will use WasalX?",
  "public.request.teamSizeChoose": "Choose a size",
  "public.request.teamSize.1-5": "1 to 5",
  "public.request.teamSize.6-20": "6 to 20",
  "public.request.teamSize.21-50": "21 to 50",
  "public.request.teamSize.51+": "51 or more",
  "public.request.message": "What would you like to use it for? (optional)",
  "public.request.privacy":
    "We use these details only to answer your request. We delete them 90 days after the request is closed, or after a year if it is never closed.",
  "public.request.privacyLink": "Read the privacy policy",
  "public.request.submit": "Send request",
  "public.request.submitting": "Sending…",
  "public.request.invalid.fullName": "Enter your name, up to 120 characters.",
  "public.request.invalid.email":
    "Enter an email address, such as name@company.com.",
  "public.request.invalid.organization":
    "Enter your organization’s name, up to 160 characters.",
  "public.request.invalid.teamSize": "Choose a team size.",
  "public.request.invalid.message": "Use up to 2,000 characters.",
  "public.request.limit":
    "We’re getting a lot of requests. Wait a minute, then send yours again.",
  "public.request.failed":
    "Your request wasn’t sent. Try again, or email us at {email}.",
  "public.request.done": "We have your request",
  "public.request.doneDetail":
    "We’ll reply by email. You don’t need to send it again.",
  "public.request.home": "Back to the home page",
  "public.queue.title": "Access requests",
  "public.queue.description":
    "People who asked for a workspace on the public site.",
  "public.queue.back": "Back to the console",
  "public.queue.view": "Requests to show",
  "public.queue.open": "Open",
  "public.queue.closed": "Closed",
  "public.queue.loading": "Loading requests…",
  "public.queue.empty.open": "No open requests.",
  "public.queue.empty.closed": "No closed requests in the last 90 days.",
  "public.queue.failed": "Requests couldn’t be loaded.",
  "public.queue.retry": "Try again",
  "public.queue.changeFailed":
    "The change wasn’t saved. Check the request, then try again.",
  "public.queue.conflict":
    "Someone else changed this request. The list now shows the latest version.",
  "public.queue.more": "Load more",
  "public.queue.teamSize": "Team of {size}",
  "public.queue.language.en": "Prefers English",
  "public.queue.language.ar": "Prefers Arabic",
  "public.queue.state.NEW": "New",
  "public.queue.state.CONTACTED": "Contacted",
  "public.queue.state.ACCEPTED": "Accepted",
  "public.queue.state.DECLINED": "Declined",
  "public.queue.action.CONTACTED": "Mark contacted",
  "public.queue.action.ACCEPTED": "Accept",
  "public.queue.action.DECLINED": "Decline",
  "public.queue.action.delete": "Delete",
  "public.queue.actionFor": "{action}: {organization}",
  "public.queue.deleteConfirm":
    "Delete this request and the person’s details? This can’t be undone.",
  "public.queue.deleteCancel": "Keep it",
  "public.queue.acceptNote":
    "Accepting closes the request. It doesn’t create a workspace or email the person. Create the workspace from the console.",
  "public.legal.unavailable":
    "This page can’t be loaded right now. Try again in a minute.",
  "public.site.title": "Public pages",
  "public.site.description":
    "The terms, privacy policy and company details that visitors see.",
  "public.site.choose": "Text to edit",
  "public.site.company": "Company details",
  "public.site.terms": "Terms",
  "public.site.privacy": "Privacy policy",
  "public.site.missing": "Still missing: {names}",
  "public.site.missingDetail":
    "Visitors see text that reads properly without these. Fill them in to add them to the pages.",
  "public.site.complete": "Every company detail is filled in.",
  "public.site.companyNote":
    "Changes appear on the public pages within a minute.",
  "public.site.localized.en": "{name} (English)",
  "public.site.localized.ar": "{name} (Arabic)",
  "public.site.detail.legalName": "Legal name",
  "public.site.detail.registrationNumber": "Registration number",
  "public.site.detail.address": "Address",
  "public.site.detail.contactEmail": "Contact email",
  "public.site.detail.hosting":
    "Hosting providers and countries where data is stored",
  "public.site.detail.backupDays": "Days until backups are deleted",
  "public.site.detail.exportDays":
    "Days to ask for an export after a workspace closes",
  "public.site.detail.governingLaw": "Governing law and courts",
  "public.site.detail.prevailingLanguage":
    "Language that applies if the texts differ",
  "public.site.contactEmailHelp":
    "While this is empty, the pages use the address in the server settings.",
  "public.site.notSet": "Not set",
  "public.site.invalid.detail": "Check this value.",
  "public.site.invalid.contactEmail":
    "Enter an email address, such as name@company.com.",
  "public.site.invalid.days": "Enter a whole number from 1 to 9999.",
  "public.site.live.default": "Visitors see the default text.",
  "public.site.live.version":
    "Visitors see version {version}, in force from {date}.",
  "public.site.scheduled":
    "Version {version} starts on {date}. Saving a new version replaces it.",
  "public.site.english": "English text",
  "public.site.arabic": "Arabic text",
  "public.site.format":
    "Start each heading with “## ” and each list item with “- ”. To use a company detail, write its code, such as {example}. A line is left out while its detail is missing, unless you add other words after a “|”.",
  "public.site.codes": "Company detail codes",
  "public.site.invalid.empty": "Write the text for this language.",
  "public.site.invalid.tooLong":
    "This text is too long. Use up to {limit} characters.",
  "public.site.invalid.characters":
    "This text has hidden characters that can’t be published. Paste it again as plain text.",
  "public.site.invalid.heading":
    "Start the text with a heading, such as “## Title”.",
  "public.site.invalid.detailCode":
    "Check the curly brackets. One of them isn’t a known company detail code.",
  "public.site.effective": "In force from",
  "public.site.effectiveHelp": "Today or later, by UTC date.",
  "public.site.invalid.effective": "Choose today or a later date.",
  "public.site.language.en": "English",
  "public.site.language.ar": "Arabic",
  "public.site.preview": "Preview",
  "public.site.save": "Save new version",
  "public.site.saving": "Saving…",
  "public.site.saved": "Version {version} is saved.",
  "public.site.saveFailed":
    "It wasn’t saved. Your text is still here. Try again.",
  "public.site.conflict":
    "Someone else saved a newer version. Copy anything you need from your text, then load their version.",
  "public.site.loadLatest": "Load the latest version",
  "public.site.history": "Earlier versions",
  "public.site.historyEmpty": "Nothing has been saved yet.",
  "public.site.version": "Version {version}",
  "public.site.savedAt": "Saved {time}",
  "public.site.starts": "In force from {date}",
  "public.site.use": "Put in the editor",
  "public.site.useFor": "Put version {version} in the editor",
  "public.site.useDefault": "Put the default text in the editor",
  "public.site.loaded":
    "The text is in the editor. Visitors see it only after you save.",
  "public.site.unsaved": "You have changes that aren’t saved.",
} as const satisfies MessageDictionary;
