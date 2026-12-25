import type { MailboxConfig } from "../../lib/mailbox-contract";

const domainOf = (email: string) => email.split("@")[1]?.trim() ?? "";
const server = (prefix: string, email: string) => {
  const domain = domainOf(email);
  return domain ? `${prefix}.${domain}` : "";
};

/** Suggests the usual servers and usernames for a new address and leaves alone what was typed by hand. */
export function withAddress(
  config: MailboxConfig,
  email: string,
): MailboxConfig {
  const follow = (value: string, before: string, after: string) =>
    value === "" || value === before ? after : value;
  return {
    ...config,
    email,
    inbound: {
      ...config.inbound,
      host: follow(
        config.inbound.host,
        server("imap", config.email),
        server("imap", email),
      ),
      user: follow(config.inbound.user, config.email, email),
    },
    outbound: {
      ...config.outbound,
      host: follow(
        config.outbound.host,
        server("smtp", config.email),
        server("smtp", email),
      ),
      user: follow(config.outbound.user, config.email, email),
    },
  };
}

/** The sender name follows the team until someone types another name. */
export function withTeam(
  config: MailboxConfig,
  teams: readonly { id: string; name: string }[],
  teamId: string,
): MailboxConfig {
  const nameOf = (id: string) => teams.find((team) => team.id === id)?.name;
  const follows = config.name === "" || config.name === nameOf(config.team_id);
  return {
    ...config,
    team_id: teamId,
    name: follows ? (nameOf(teamId) ?? "") : config.name,
  };
}
