import { Injectable } from "@nestjs/common";

const setting = "ZAMMAD_HEALTH_CHECK_INTERVAL_SECONDS";
const defaultSeconds = 300;
const minimumSeconds = 60;
const maximumSeconds = 3600;

@Injectable()
export class CaseWorkspaceHealthConfig {
  readonly serviceSuffix = process.env.ZAMMAD_HEALTH_SERVICE_SUFFIX;
  readonly intervalSeconds: number;
  readonly staleAfterSeconds: number;

  constructor() {
    const suffix = this.serviceSuffix;
    if (suffix !== undefined) {
      const labels = suffix.split(".");
      // Reserve room for the controller's "zammad-" prefix, UUID and separator.
      if (
        suffix.length > 213 ||
        labels.length < 4 ||
        labels[1] !== "svc" ||
        !["local", "internal"].includes(labels.at(-1)!) ||
        !labels.every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
        )
      ) {
        throw new Error(
          "ZAMMAD_HEALTH_SERVICE_SUFFIX must be a private Kubernetes service suffix",
        );
      }
    }
    const raw = process.env[setting];
    const seconds = raw === undefined ? defaultSeconds : Number(raw);
    if (
      (raw !== undefined && !/^[0-9]+$/u.test(raw)) ||
      !Number.isSafeInteger(seconds) ||
      seconds < minimumSeconds ||
      seconds > maximumSeconds
    ) {
      throw new Error(
        `${setting} must be an integer between ${minimumSeconds} and ${maximumSeconds}`,
      );
    }
    this.intervalSeconds = seconds;
    this.staleAfterSeconds = 3 * seconds;
  }
}
