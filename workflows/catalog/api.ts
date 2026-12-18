import type { ApiCall } from "@mikxx/core";

/**
 * The Mikxx API endpoints the built-in workflow engine may call, taken from docs/API-CONTRACT.md.
 * Only endpoints a brand-scoped machine key can use are listed: credentials, channels,
 * integration activation, member roles, API keys and approval decisions are people-only
 * (dashboard) and deliberately absent. Nothing here talks to Meta directly.
 */
type Endpoint = Omit<ApiCall, "purpose">;
const B = "/v1/brands/{brandId}";

export const API = {
  health: { method: "GET", path: "/healthz" },
  ready: { method: "GET", path: "/readyz" },
  me: { method: "GET", path: "/v1/me" },
  brandGet: { method: "GET", path: B },
  membersGet: { method: "GET", path: `${B}/members` },
  approvalsList: { method: "GET", path: `${B}/approvals` },
  approvalGet: { method: "GET", path: `${B}/approvals/{id}` },
  approvalCancel: { method: "POST", path: `${B}/approvals/{id}/cancel` },

  contactsList: { method: "GET", path: `${B}/contacts` },
  contactsCreate: { method: "POST", path: `${B}/contacts` },
  contactGet: { method: "GET", path: `${B}/contacts/{id}` },
  contactPatch: { method: "PATCH", path: `${B}/contacts/{id}` },
  consent: { method: "POST", path: `${B}/contacts/{id}/consent` },
  optOut: { method: "POST", path: `${B}/contacts/{id}/opt-out` },
  conversationsList: { method: "GET", path: `${B}/conversations` },
  conversationGet: { method: "GET", path: `${B}/conversations/{id}` },
  conversationReply: { method: "POST", path: `${B}/conversations/{id}/reply` },
  conversationHandoff: { method: "POST", path: `${B}/conversations/{id}/handoff` },
  messageSend: { method: "POST", path: `${B}/messages/send` },
  messageGet: { method: "GET", path: `${B}/messages/{id}` },
  escalationsList: { method: "GET", path: `${B}/escalations` },
  escalationsCreate: { method: "POST", path: `${B}/escalations` },
  escalationResolve: { method: "POST", path: `${B}/escalations/{id}/resolve` },

  kbList: { method: "GET", path: `${B}/kb/documents` },
  kbCreate: { method: "POST", path: `${B}/kb/documents` },
  kbGet: { method: "GET", path: `${B}/kb/documents/{id}` },
  kbUpdate: { method: "PUT", path: `${B}/kb/documents/{id}` },
  kbDelete: { method: "DELETE", path: `${B}/kb/documents/{id}` },
  kbSearch: { method: "GET", path: `${B}/kb/search` },
  draftReply: { method: "POST", path: `${B}/support/draft-reply` },
  templatesList: { method: "GET", path: `${B}/templates` },
  templatesCreate: { method: "POST", path: `${B}/templates` },
  templateSubmit: { method: "POST", path: `${B}/templates/{id}/submit` },
  templatesSync: { method: "POST", path: `${B}/templates/sync` },

  campaignsList: { method: "GET", path: `${B}/campaigns` },
  campaignsCreate: { method: "POST", path: `${B}/campaigns` },
  campaignGet: { method: "GET", path: `${B}/campaigns/{id}` },
  campaignPreview: { method: "POST", path: `${B}/campaigns/{id}/preview-audience` },
  campaignRequestLaunch: { method: "POST", path: `${B}/campaigns/{id}/request-launch` },
  campaignPause: { method: "POST", path: `${B}/campaigns/{id}/pause` },
  leadsList: { method: "GET", path: `${B}/leads` },
  leadsCreate: { method: "POST", path: `${B}/leads` },
  leadScore: { method: "POST", path: `${B}/leads/{id}/score` },
  contactStage: { method: "PATCH", path: `${B}/contacts/{id}/stage` },
  activitiesList: { method: "GET", path: `${B}/contacts/{id}/activities` },
  activitiesCreate: { method: "POST", path: `${B}/contacts/{id}/activities` },
  pipeline: { method: "GET", path: `${B}/crm/pipeline` },
  socialList: { method: "GET", path: `${B}/social/posts` },
  socialCreate: { method: "POST", path: `${B}/social/posts` },
  socialRequestPublish: { method: "POST", path: `${B}/social/posts/{id}/request-publish` },
  // Direct connectors: {id} is the connector key (smtp, hostinger_email, telegram, website_api).
  connectorSend: { method: "POST", path: `${B}/connectors/{id}/send` },
  webhookDeliver: { method: "POST", path: `${B}/connectors/custom_webhook/deliver` },
  connectorDeliveries: { method: "GET", path: `${B}/connectors/deliveries` },
  sheetAppend: { method: "POST", path: `${B}/connectors/google_sheets/append` },
  driveFile: { method: "POST", path: `${B}/connectors/google_drive/files` },
  analyticsReport: { method: "POST", path: `${B}/connectors/google_analytics/report` },
  adsBudgetGet: { method: "GET", path: `${B}/ads/budget` },
  adsList: { method: "GET", path: `${B}/ads/campaigns` },
  adsCreate: { method: "POST", path: `${B}/ads/campaigns` },
  adsRequestCreate: { method: "POST", path: `${B}/ads/campaigns/{id}/request-create` },
  adsRequestActivate: { method: "POST", path: `${B}/ads/campaigns/{id}/request-activate` },
  adsRequestBudget: { method: "POST", path: `${B}/ads/campaigns/{id}/request-budget` },
  adsPause: { method: "POST", path: `${B}/ads/campaigns/{id}/pause` },

  integrationsList: { method: "GET", path: `${B}/integrations` },
  workflowsCatalog: { method: "GET", path: "/v1/workflows" },
  workflowGet: { method: "GET", path: "/v1/workflows/{id}" },
  wfConfigGet: { method: "GET", path: `${B}/workflows/{id}/config` },
  wfConfigPut: { method: "PUT", path: `${B}/workflows/{id}/config` },
  wfConfigHistory: { method: "GET", path: `${B}/workflows/{id}/config/history` },
  runsCreate: { method: "POST", path: `${B}/workflow-runs` },
  runPatch: { method: "PATCH", path: `${B}/workflow-runs/{id}` },
  runsList: { method: "GET", path: `${B}/workflow-runs` },
  approvalRequest: { method: "POST", path: `${B}/workflow-runs/{id}/approval-request` },
  auditList: { method: "GET", path: `${B}/audit` },
  analytics: { method: "GET", path: `${B}/analytics/summary` },
} as const satisfies Record<string, Endpoint>;

export type ApiKey = keyof typeof API;
