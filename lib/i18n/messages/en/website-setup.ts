import { englishWebChat } from "./web-chat";

export const englishWebsiteSetup = {
  title: "Set up website chat",
  resume: "Finish setting up this connection",
  name: "Internal connection name",
  brand: "Name visitors see",
  welcome: "Greeting (optional)",
  defaultGreeting: englishWebChat.welcome,
  origins: "Allowed websites",
  example: "https://shop.example.test",
  originsHelp:
    "One exact HTTPS origin per line. Include a non-default port if needed. Leave out paths, wildcards and trailing slashes.",
  nameError:
    "Enter a connection name of up to 256 characters without control characters or secret references.",
  brandError:
    "Enter a public name of up to 128 characters without control characters.",
  welcomeError: "Use up to 512 characters without control characters.",
  originsError:
    "Enter up to 256 exact HTTPS origins, separate from the portal, widget and chat API. Shorten long lists.",
  anonymous: "Allow visitors to chat without signing in",
  anonymousError:
    "Allow anonymous chat to continue. Verified chat requires a server-side identity service.",
  access: "Visitor identity",
  accessHelp:
    "Anonymous chat needs no vendor account. Verified chat is unavailable until your server can confirm visitor identities.",
  enable: "Enable chat",
  install: "Install website chat",
  files:
    "Serve website.js, assets and fonts under /web-chat/ on your website. Add this code to a JavaScript module.",
  more: "Website requirements",
  requirements:
    "Allow the widget origin in frame-src and the API origin in connect-src. Call dispose() before switching visitors or removing chat.",
  unavailable:
    "Website chat is unavailable. Ask your administrator to configure the widget and chat API origins.",
  unknown:
    "Setup may already have created a connection. Check with your administrator before starting another setup.",
  another: "Set up another website",
  storage:
    "Allow tab storage so the browser can prevent duplicate connections.",
} as const;
