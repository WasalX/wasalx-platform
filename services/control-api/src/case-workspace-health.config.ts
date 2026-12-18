import { Injectable } from "@nestjs/common";

const setting = "ZAMMAD_HEALTH_CHECK_INTERVAL_SECONDS";
const defaultSeconds = 300;
const minimumSeconds = 60;
const maximumSeconds = 3600;

@Injectable()
export class CaseWorkspaceHealthConfig {
  readonly intervalSeconds: number;
  readonly staleAfterSeconds: number;

  constructor() {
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
