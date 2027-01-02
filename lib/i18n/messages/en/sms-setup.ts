export const englishSmsSetup = {
  title: "Connect SMS",
  twilio: "Twilio SMS",
  vonage: "Vonage SMS",
  unifonic: "Unifonic SMS",
  provider: "SMS provider",
  name: "Connection name",
  sender: "Sender number",
  senderHint: "Include + and the country code, for example +12025550123.",
  accountSid: "Account SID",
  accountId: "Account ID",
  senderId: "Registered sender ID",
  token: "Auth token",
  apiKey: "API key",
  apiSecret: "API secret",
  appSid: "App SID",
  algorithm: "Webhook signing",
  standard: "Use auth token",
  keyId: "Signing key ID",
  hmacKey: "Signing secret",
  vonageSigning: "HMAC-SHA256 signing secret",
  reportSecret: "Delivery report secret",
  keywords: "Extra opt-out phrases (optional)",
  keywordsHint:
    "One phrase per line. Built-in Arabic and English phrases such as توقف and STOP always apply.",
  delivery:
    "Delivery reports only. Unifonic cannot receive replies or opt-outs here.",
  nameError:
    "Enter a name of up to 256 characters without links or credentials.",
  senderError: "Enter + followed by 6–15 digits, including the country code.",
  accountSidError: "Enter AC followed by 32 hexadecimal characters.",
  accountIdError: "Use up to 128 letters, digits, hyphens or underscores.",
  senderIdError:
    "Use 1–11 letters or digits, with spaces or hyphens only between them.",
  tokenError:
    "Enter 16–4,096 printable ASCII characters without spaces or links.",
  apiKeyError: "Enter the eight letters or digits of your API key.",
  keyIdError: "Enter webhooks_sharedkey_ followed by 26 letters or digits.",
  hmacKeyError:
    "Enter a separate signing secret of at least 16 characters, up to 4,096 bytes.",
  vonageError: "Enter a separate signing secret of 16–512 characters.",
  reportError: "Enter a separate report secret of 16–256 characters.",
  keywordsError:
    "Use up to 64 phrases of 64 characters each, without links or credentials.",
  submit: "Verify and connect",
  lost: "Setup could not be confirmed. Check the original request before continuing.",
  recover: "Recover setup",
  recovered: "Setup recovered. Re-enter the credentials to connect.",
  uncertain:
    "Activation could not be confirmed. Check Channels before trying again.",
  active: "SMS connected",
};
