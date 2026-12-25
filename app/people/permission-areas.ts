import {
  tenantPermissions,
  type Permission,
} from "../../lib/tenant-permissions.ts";

type Subject = Permission extends `${infer Name}:${string}` ? Name : never;

export const PERMISSION_AREAS = [
  "conversations",
  "channels",
  "automation",
  "workspace",
  "security",
] as const;
type Area = (typeof PERMISSION_AREAS)[number];

/** A permission about something new does not compile until it has an area here. */
const AREA_OF: Record<Subject, Area> = {
  ticket: "conversations",
  case: "conversations",
  delivery: "conversations",
  review: "conversations",
  connection: "channels",
  group: "channels",
  rule: "automation",
  bot: "automation",
  team: "workspace",
  settings: "workspace",
  billing: "workspace",
  notification: "workspace",
  release: "workspace",
  developer: "workspace",
  account: "security",
  privacy: "security",
  support: "security",
  audit: "security",
};

/** Every permission the server checks, once, under its area. */
export const permissionsByArea = () =>
  PERMISSION_AREAS.map((area) => ({
    area,
    permissions: tenantPermissions.filter(
      (permission) => AREA_OF[permission.split(":", 1)[0] as Subject] === area,
    ),
  }));
