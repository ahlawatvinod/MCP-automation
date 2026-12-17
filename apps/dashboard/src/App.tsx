import {
  BookOpen,
  Building2,
  CheckSquare,
  Contact,
  LayoutDashboard,
  LogOut,
  Megaphone,
  MessagesSquare,
  Plug,
  ScrollText,
  Send,
  Shield,
  Target,
  TrendingUp,
  Workflow,
} from "lucide-react";
import { Cable } from "lucide-react";
import { Bot } from "lucide-react";
import { ListChecks } from "lucide-react";
import { useEffect, useState } from "react";
import { BrowserRouter, NavLink, Navigate, Route, Routes } from "react-router-dom";
import { get } from "./api.ts";
import { AdminPage } from "./pages/Admin.tsx";
import { AdsPage } from "./pages/Ads.tsx";
import { AiPage } from "./pages/Ai.tsx";
import { ApprovalsPage } from "./pages/Approvals.tsx";
import { AuditPage } from "./pages/Audit.tsx";
import { ConnectPage } from "./pages/Connect.tsx";
import { ConnectionsPage } from "./pages/Connections.tsx";
import { CampaignsPage } from "./pages/Campaigns.tsx";
import { ContactsPage } from "./pages/Contacts.tsx";
import { ConversationsPage } from "./pages/Conversations.tsx";
import { IntegrationsPage } from "./pages/Integrations.tsx";
import { KnowledgePage } from "./pages/Knowledge.tsx";
import { LeadsPage } from "./pages/Leads.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { SignInPage } from "./pages/SignIn.tsx";
import { SocialPage } from "./pages/Social.tsx";
import { WorkflowsPage } from "./pages/Workflows.tsx";
import { SetupPage } from "./pages/Setup.tsx";
import { InvitePage } from "./pages/setup/Invite.tsx";
import { SessionProvider, useSession } from "./session.tsx";
import { Chip, IconButton, Select, ToastProvider } from "./ui.tsx";

const NAV = [
  { to: "/", icon: LayoutDashboard, label: "Overview" },
  { to: "/approvals", icon: CheckSquare, label: "Approvals", badge: true },
  { to: "/conversations", icon: MessagesSquare, label: "Conversations" },
  { to: "/contacts", icon: Contact, label: "Contacts" },
  { to: "/knowledge", icon: BookOpen, label: "Knowledge" },
  { to: "/campaigns", icon: Send, label: "Campaigns" },
  { to: "/social", icon: Megaphone, label: "Social" },
  { to: "/ads", icon: Target, label: "Ads" },
  { to: "/leads", icon: TrendingUp, label: "Leads & CRM" },
  { to: "/workflows", icon: Workflow, label: "Workflows" },
  { to: "/integrations", icon: Plug, label: "Integrations" },
  { to: "/ai", icon: Bot, label: "AI" },
  { to: "/audit", icon: ScrollText, label: "Audit" },
  { to: "/connections", icon: Cable, label: "Connected apps" },
];

function Shell() {
  const { me, brands, brandId, setBrandId, signOut, role } = useSession();
  const [pending, setPending] = useState(0);
  const [flags, setFlags] = useState<{ live_mode?: boolean; outbound_paused?: boolean }>({});

  useEffect(() => {
    if (!brandId) return;
    const load = () =>
      get<{ items: unknown[] }>(`/v1/brands/${brandId}/approvals?status=pending&limit=200`)
        .then((r) => setPending(r.items.length))
        .catch(() => setPending(0));
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [brandId]);
  useEffect(() => {
    get("/readyz").then(setFlags).catch(() => undefined);
  }, []);

  if (!me) return null;
  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <div className="logo" aria-hidden>
          M
        </div>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === "/"} aria-label={n.label} data-tip={n.label} className={({ isActive }) => (isActive ? "active" : "")}>
            <n.icon size={20} aria-hidden />
            {n.badge && pending > 0 && <span className="badge-dot">{pending > 99 ? "99+" : pending}</span>}
          </NavLink>
        ))}
        <span className="spacer" />
        {me.is_superadmin && (
          <NavLink to="/setup" aria-label="Setup" data-tip="Setup" className={({ isActive }) => (isActive ? "active" : "")}>
            <ListChecks size={20} aria-hidden />
          </NavLink>
        )}
        {me.is_superadmin && (
          <NavLink to="/admin" aria-label="Admin" data-tip="Admin" className={({ isActive }) => (isActive ? "active" : "")}>
            <Shield size={20} aria-hidden />
          </NavLink>
        )}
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
              style={{ minWidth: 220 }}
            />
          ) : (
            <span className="muted">No brands</span>
          )}
          {role && <Chip>{role.replace("_", " ")}</Chip>}
          <span className="grow" />
          {flags.outbound_paused && <Chip tone="danger">Outbound paused</Chip>}
          <Chip tone={flags.live_mode ? "ok" : "info"}>{flags.live_mode ? "Live" : "Sandbox"}</Chip>
          <span className="faint">{me.email}</span>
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
          <Route path="/integrations" element={<IntegrationsPage />} />
          <Route path="/ai" element={<AiPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/connect" element={<ConnectPage />} />
          <Route path="/connections" element={<ConnectionsPage />} />
          <Route path="/admin" element={me.is_superadmin ? <AdminPage /> : <Navigate to="/" />} />
          <Route path="/setup" element={<SetupPage />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </div>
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
