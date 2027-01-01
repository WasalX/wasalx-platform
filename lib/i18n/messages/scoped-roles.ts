import type { Locale } from "../locales.ts";
import type { DictionaryFor } from "../translate.ts";

const en = {
  scopedRoles: "Scoped roles",
  scopeTenant: "Tenant",
  roleName: "Role name",
  permissions: "Permissions",
  createRole: "Create role",
  assignRole: "Assign role",
  choose: "Choose…",
  scope: "Scope",
  mailbox: "Mailbox",
  noneAvailable: "None available",
  roleLoadFailed: "Couldn’t load the choices. Try again.",
  roleSaveFailed:
    "Couldn’t confirm this change. Check your access and selections.",
  roleCreated: "Role created.",
  roleAssigned: "Role assigned.",
} as const;

const ar = {
  scopedRoles: "الأدوار المقيّدة بالنطاق",
  scopeTenant: "المؤسسة",
  roleName: "اسم الدور",
  permissions: "الصلاحيات",
  createRole: "إنشاء دور",
  assignRole: "إسناد الدور",
  choose: "اختر…",
  scope: "النطاق",
  mailbox: "صندوق البريد",
  noneAvailable: "لا توجد خيارات متاحة",
  roleLoadFailed: "تعذّر تحميل الخيارات. حاول مرة أخرى.",
  roleSaveFailed: "تعذّر تأكيد التغيير. تحقّق من صلاحياتك واختياراتك.",
  roleCreated: "تم إنشاء الدور.",
  roleAssigned: "تم إسناد الدور.",
} as const;

// TeamAccess is loaded on demand, so these labels stay out of the workspace bootstrap.
export const scopedRoleMessages = { en, ar } satisfies Record<
  Locale,
  DictionaryFor<typeof en>
>;
