/*
 * The universal module catalogue. Data, not code paths: a website enables
 * the modules that apply to it in its own mikxx.config.json, and a module
 * that isn't listed here yet can still be reported under any new ID (with a
 * label), so adding a module never needs a new SDK release.
 *
 * `level` is the lowest Control Centre permission level whose data the
 * module's progress may describe; it is advisory for the dashboard.
 */
export const moduleCatalogue = [
    { moduleId: "web-dev", label: "Website development", group: "Build", level: 1 },
    { moduleId: "master-data", label: "Master data management", group: "Build", level: 1 },
    { moduleId: "seo", label: "SEO", group: "Growth", level: 1 },
    { moduleId: "qa", label: "Testing and QA", group: "Build", level: 1 },
    { moduleId: "mobile", label: "Android and iOS development", group: "Build", level: 1 },
    { moduleId: "ad-creatives", label: "Image and video advertisements", group: "Growth", level: 2 },
    { moduleId: "social", label: "Social media", group: "Growth", level: 2 },
    { moduleId: "cms", label: "Content management", group: "Build", level: 1 },
    { moduleId: "crm", label: "Lead generation and CRM", group: "Business", level: 2 },
    { moduleId: "sales-marketing", label: "Sales and marketing", group: "Business", level: 2 },
    { moduleId: "call-centre", label: "Call centre", group: "Business", level: 2 },
    { moduleId: "support", label: "Customer support", group: "Business", level: 2 },
    { moduleId: "legal", label: "Legal and compliance", group: "Governance", level: 3 },
    { moduleId: "finance", label: "Finance and accounting", group: "Business", level: 2 },
    { moduleId: "billing", label: "Billing, subscriptions and payments", group: "Business", level: 2 },
    { moduleId: "hr", label: "HR and employee management", group: "Business", level: 3 },
    { moduleId: "tooling", label: "APIs, plugins, libraries, repositories, tools, skills and MCP servers", group: "Platform", level: 1 },
    { moduleId: "ai-automation", label: "AI agents and automation", group: "Platform", level: 1 },
    { moduleId: "security-performance", label: "Security and performance", group: "Platform", level: 1 },
    { moduleId: "backup-dr", label: "Backup and disaster recovery", group: "Platform", level: 1 },
];
export const moduleIds = moduleCatalogue.map((m) => m.moduleId);
/** The catalogue entry, or a generic one for a module added after this SDK version. */
export function moduleInfo(moduleId, label) {
    return moduleCatalogue.find((m) => m.moduleId === moduleId) ?? { moduleId, label: label ?? moduleId, group: "Other", level: 1 };
}
