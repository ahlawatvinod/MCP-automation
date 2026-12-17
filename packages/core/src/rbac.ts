/**
 * Role-based access. Superadmins manage the platform; every other permission is per brand.
 * Machine clients (MCP server, external services, the built-in workflow engine) get scopes on their API key and can never approve anything.
 */
export const BRAND_ROLES = ["brand_admin", "approver", "marketer", "support_agent", "viewer"] as const;
export type BrandRole = (typeof BRAND_ROLES)[number];

export const PERMISSIONS = [
  "brand.read",
  "brand.manage",
  "credentials.manage",
  "integrations.manage",
  "contacts.read",
  "contacts.write",
  "consent.write",
  "conversations.read",
  "conversations.reply",
  "kb.read",
  "kb.write",
  "templates.read",
  "templates.write",
  "campaigns.read",
  "campaigns.write",
  "social.read",
  "social.write",
  "ads.read",
  "ads.write",
  "leads.read",
  "leads.write",
  "approvals.read",
  "approvals.request",
  "approvals.decide",
  "workflows.read",
  "workflows.manage",
  "workflows.run",
  "audit.read",
  "analytics.read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL: Permission[] = [...PERMISSIONS];
const READS: Permission[] = PERMISSIONS.filter((p) => p.endsWith(".read"));

export const ROLE_PERMISSIONS: Record<BrandRole, Permission[]> = {
  brand_admin: ALL,
  approver: [...READS, "approvals.decide", "approvals.request"],
  marketer: [
    ...READS,
    "contacts.write",
    "consent.write",
    "templates.write",
    "campaigns.write",
    "social.write",
    "ads.write",
    "leads.write",
    "kb.write",
    "approvals.request",
    "workflows.run",
  ],
  support_agent: [
    "brand.read",
    "contacts.read",
    "contacts.write",
    "consent.write",
    "conversations.read",
    "conversations.reply",
    "kb.read",
    "templates.read",
    "leads.read",
    "approvals.request",
  ],
  viewer: READS.filter((p) => p !== "audit.read"),
};

/** Scopes a machine key may hold. approvals.decide and credentials.manage are never grantable. */
export const MACHINE_GRANTABLE: Permission[] = PERMISSIONS.filter(
  (p) => !["approvals.decide", "credentials.manage", "brand.manage", "integrations.manage"].includes(p),
);

export function roleAllows(role: BrandRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function scopesAllow(scopes: readonly string[], permission: Permission): boolean {
  if (!MACHINE_GRANTABLE.includes(permission)) return false;
  return scopes.includes(permission) || scopes.includes("*");
}

/**
 * Scopes of the built-in workflow engine's short-lived, brand-bound principal. Same bound as
 * a machine key: it can request approvals but never decide them or touch credentials.
 */
export const ENGINE_SCOPES: Permission[] = [...MACHINE_GRANTABLE];
