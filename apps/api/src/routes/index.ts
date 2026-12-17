import type { FastifyInstance } from "fastify";
import ads from "./ads.ts";
import approvals from "./approvals.ts";
import audit from "./audit.ts";
import auth from "./auth.ts";
import brands from "./brands.ts";
import campaigns from "./campaigns.ts";
import contacts from "./contacts.ts";
import conversations from "./conversations.ts";
import health from "./health.ts";
import integrations from "./integrations.ts";
import kb from "./kb.ts";
import leads from "./leads.ts";
import social from "./social.ts";
import templates from "./templates.ts";
import webhooks from "./webhooks.ts";
import workflows from "./workflows.ts";

export const ROUTES: ((app: FastifyInstance) => Promise<void>)[] = [
  health, auth, brands, approvals, contacts, conversations, kb, templates, webhooks,
  campaigns, leads, social, ads, integrations, workflows, audit,
];
