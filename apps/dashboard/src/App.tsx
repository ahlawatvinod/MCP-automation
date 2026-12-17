import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  Building2,
  Cable,
  CheckSquare,
  Contact,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  LogOut,
  Megaphone,
  MessagesSquare,
  Monitor,
  Moon,
  Plug,
  ScrollText,
  Send,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Sun,
  Target,
  TrendingUp,
  Users,
  Workflow,
  Wrench,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { get } from "./api.ts";
import { applyTheme, storedTheme, useLive, type ThemeMode } from "./live.ts";
import { AdminPage } from "./pages/Admin.tsx";
import { AdsPage } from "./pages/Ads.tsx";
import { AiPage } from "./pages/Ai.tsx";
import { ApprovalsPage } from "./pages/Approvals.tsx";
import { AuditPage } from "./pages/Audit.tsx";
import { BrandsPage } from "./pages/Brands.tsx";
import { ConnectPage } from "./pages/Connect.tsx";
import { ConnectionsPage } from "./pages/Connections.tsx";
import { CampaignsPage } from "./pages/Campaigns.tsx";
import { ContactsPage } from "./pages/Contacts.tsx";
import { ConversationsPage } from "./pages/Conversations.tsx";
import { IntegrationsPage } from "./pages/Integrations.tsx";
import { KnowledgePage } from "./pages/Knowledge.tsx";
import { LeadsPage } from "./pages/Leads.tsx";
import { McpToolsPage } from "./pages/McpTools.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { ReportsPage } from "./pages/Reports.tsx";
import { RunsPage } from "./pages/Runs.tsx";
import { SecurityPage } from "./pages/Security.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SignInPage } from "./pages/SignIn.tsx";
import { SocialPage } from "./pages/Social.tsx";
import { UsersPage } from "./pages/Users.tsx";
import { WorkflowBuilderPage } from "./pages/WorkflowBuilder.tsx";
import { WorkflowsPage } from "./pages/Workflows.tsx";
import { SetupPage } from "./pages/Setup.tsx";
import { InvitePage } from "./pages/setup/Invite.tsx";
import { SessionProvider, useSession } from "./session.tsx";
import { Chip, Drawer, IconButton, Select, ToastProvider } from "./ui.tsx";

interface NavItem {
  to: string;
  icon: LucideIcon;
  label: string;
  badge?: "approvals" | "runs" | "inbox";
  superadmin?: boolean;
}

/** Main rail: the pages used every day. */
const NAV: (NavItem | "-")[] = [
  { to: "/", icon: LayoutDashboard, label: "Overview" },
  { to: "/approvals", icon: CheckSquare, label: "Approvals", badge: "approvals" },
  "-",
  { to: "/workflows", icon: Workflow, label: "Workflows" },
  { to: "/workflows/new", icon: Sparkles, label: "Workflow builder" },
  { to: "/runs", icon: Activity, label: "Execution history", badge: "runs" },
  { to: "/integrations", icon: Plug, label: "Integrations" },
  "-",
  { to: "/conversations", icon: MessagesSquare, label: "WhatsApp inbox", badge: "inbox" },
  { to: "/leads", icon: TrendingUp, label: "CRM" },
  { to: "/social", icon: Megaphone, label: "Meta publishing" },
  { to: "/ads", icon: Target, label: "Ads manager" },
  { to: "/mcp", icon: Wrench, label: "MCP tools" },
  { to: "/reports", icon: BarChart3, label: "Reports" },
];

/** Everything else, one tap away in the "More" sheet. */
const MORE: NavItem[] = [
  { to: "/contacts", icon: Contact, label: "Contacts" },
  { to: "/campaigns", icon: Send, label: "Campaigns" },
  { to: "/knowledge", icon: BookOpen, label: "Knowledge" },
  { to: "/ai", icon: Bot, label: "AI" },
  { to: "/brands", icon: Building2, label: "Brands" },
  { to: "/users", icon: Users, label: "Users" },
  { to: "/security", icon: ShieldCheck, label: "Security" },
  { to: "/audit", icon: ScrollText, label: "Audit logs" },
  { to: "/connections", icon: Cable, label: "Connected apps" },
  { to: "/settings", icon: Settings, label: "Settings" },
  { to: "/setup", icon: ListChecks, label: "Setup", superadmin: true },
  { to: "/admin", icon: Shield, label: "Admin", superadmin: true },
];

const THEME_NEXT: Record<ThemeMode, ThemeMode> = { auto: "light", light: "dark", dark: "auto" };
const THEME_ICON: Record<ThemeMode, LucideIcon> = { auto: Monitor, light: Sun, dark: Moon };
const THEME_LABEL: Record<ThemeMode, string> = { auto: "Theme: auto", light: "Theme: day", dark: "Theme: night" };

function Shell() {
  const { me, brands, brandId, setBrandId, signOut, role } = useSession();
  const location = useLocation();
  const [flags, setFlags] = useState<{ live_mode?: boolean; outbound_paused?: boolean; transport?: string }>({});
  const [more, setMore] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(storedTheme());
  const { counters, connected } = useLive(brandId);

  useEffect(() => {
    get("/readyz").then(setFlags).catch(() => undefined);
  }, []);
  useEffect(() => setMore(false), [location.pathname]);

  if (!me) return null;
  const badge = (k?: NavItem["badge"]) => (k === "approvals" ? counters?.pending_approvals : k === "runs" ? counters?.runs_active : k === "inbox" ? counters?.conversations_waiting : 0) ?? 0;
  const ThemeIcon = THEME_ICON[theme];
  const moreActive = MORE.some((m) => location.pathname.startsWith(m.to));

  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <div className="logo" aria-hidden>
          M
        </div>
        {NAV.map((n, i) =>
          n === "-" ? (
            <span key={`g${i}`} className="group" aria-hidden />
          ) : (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === "/" || n.to === "/workflows"}
              aria-label={n.label}
              data-tip={n.label}
              className={({ isActive }) => (isActive ? "active" : "")}
            >
              <n.icon size={20} aria-hidden />
              {badge(n.badge) > 0 && <span className="badge-dot">{badge(n.badge) > 99 ? "99+" : badge(n.badge)}</span>}
            </NavLink>
          ),
        )}
        <span className="spacer" />
        <button type="button" className={`icon-btn ${moreActive ? "filled" : ""}`} aria-label="More pages" data-tip="More" onClick={() => setMore(true)}>
          <LayoutGrid size={20} aria-hidden />
        </button>
        <IconButton
          icon={ThemeIcon}
          label={THEME_LABEL[theme]}
          onClick={() => {
            const t = THEME_NEXT[theme];
            setTheme(t);
            applyTheme(t);
          }}
        />
        <IconButton icon={LogOut} label="Sign out" onClick={signOut} />
      </nav>
      <div className="main">
        <header className="topbar">
          <Building2 size={18} className="muted" aria-hidden />
          {brands.length > 0 ? (
            <Select
              label="Brand"
              compact
              value={brandId ?? ""}
              onChange={(e) => setBrandId(e.target.value)}
              options={brands.map((x) => ({ value: x.id, label: x.name }))}
              style={{ minWidth: 200 }}
            />
          ) : (
            <span className="muted">No brands</span>
          )}
          {role && <Chip>{role.replace("_", " ")}</Chip>}
          <span className="grow" />
          <span className={`dot ${connected ? "ok" : ""}`} title={connected ? "Live updates connected" : "Live updates offline"} aria-label={connected ? "Live updates connected" : "Live updates offline"} />
          {flags.outbound_paused && <Chip tone="danger">Outbound paused</Chip>}
          <Chip tone={flags.live_mode ? "ok" : "info"}>{flags.live_mode ? "Live" : "Sandbox"}</Chip>
          <span className="faint hide-sm">{me.email}</span>
        </header>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/approvals" element={<ApprovalsPage />} />
          <Route path="/conversations" element={<ConversationsPage />} />
          <Route path="/contacts" element={<ContactsPage />} />
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/campaigns" element={<CampaignsPage />} />
          <Route path="/social" element={<SocialPage />} />
          <Route path="/ads" element={<AdsPage />} />
          <Route path="/leads" element={<LeadsPage />} />
          <Route path="/workflows" element={<WorkflowsPage />} />
          <Route path="/workflows/:id" element={<WorkflowBuilderPage />} />
          <Route path="/runs" element={<RunsPage />} />
          <Route path="/integrations" element={<IntegrationsPage />} />
          <Route path="/mcp" element={<McpToolsPage />} />
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/brands" element={<BrandsPage />} />
          <Route path="/users" element={<UsersPage />} />
          <Route path="/security" element={<SecurityPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/ai" element={<AiPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/connections" element={<ConnectionsPage />} />
          <Route path="/admin" element={me.is_superadmin ? <AdminPage /> : <Navigate to="/" />} />
          <Route path="/setup" element={<SetupPage />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </div>
      <Drawer open={more} onClose={() => setMore(false)} title="More">
        <div className="tiles">
          {MORE.filter((m) => !m.superadmin || me.is_superadmin).map((m) => (
            <NavLink key={m.to} to={m.to} className={({ isActive }) => `tile ${isActive ? "active" : ""}`}>
              <m.icon size={22} aria-hidden />
              <span>{m.label}</span>
            </NavLink>
          ))}
        </div>
      </Drawer>
    </div>
  );
}

function Gate() {
  const { me } = useSession();
  // One-time invite links open without a session.
  if (window.location.pathname === "/invite") return <InvitePage />;
  return me ? <Shell /> : <SignInPage />;
}

export function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <SessionProvider>
          <Gate />
        </SessionProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
