import { ChevronDown, Loader2, X, type LucideIcon } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { ApiError, POLICY_TEXT, isApprovalPending } from "./api.ts";

/* Floating-label fields: a real <label> sits inside the filled field and floats up. */
type FieldBase = { label: string; compact?: boolean; icon?: LucideIcon };

export function Field({ label, compact, icon: Icon, className, ...rest }: FieldBase & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <span className={`field ${compact ? "compact" : ""} ${Icon ? "has-lead" : ""} ${className ?? ""}`}>
      {Icon && <Icon size={16} className="lead" aria-hidden />}
      <input id={id} placeholder=" " {...rest} />
      <label htmlFor={id}>{label}</label>
    </span>
  );
}

export function TextArea({ label, className, ...rest }: FieldBase & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId();
  return (
    <span className={`field ${className ?? ""}`}>
      <textarea id={id} placeholder=" " {...rest} />
      <label htmlFor={id}>{label}</label>
    </span>
  );
}

export function Select({
  label,
  compact,
  options,
  className,
  ...rest
}: FieldBase & SelectHTMLAttributes<HTMLSelectElement> & { options: (string | { value: string; label: string })[] }) {
  const id = useId();
  return (
    <span className={`field filled ${compact ? "compact" : ""} ${className ?? ""}`}>
      <select id={id} {...rest}>
        {options.map((o) => {
          const v = typeof o === "string" ? o : o.value;
          const l = typeof o === "string" ? o || "All" : o.label;
          return (
            <option key={v} value={v}>
              {l}
            </option>
          );
        })}
      </select>
      <label htmlFor={id}>{label}</label>
      <ChevronDown size={16} className="chev" aria-hidden />
    </span>
  );
}

export function Switch({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/* Icon-only button: aria-label + tooltip from the same text. */
export function IconButton({
  icon: Icon,
  label,
  variant,
  size = 18,
  ...rest
}: { icon: LucideIcon; label: string; variant?: "filled" | "accent" | "danger" | "ok"; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`icon-btn ${variant ?? ""}`} aria-label={label} data-tip={label} {...rest}>
      <Icon size={size} aria-hidden />
    </button>
  );
}

export function Button({
  icon: Icon,
  children,
  variant,
  busy,
  ...rest
}: { icon?: LucideIcon; variant?: "primary" | "danger" | "ok"; busy?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`btn ${variant ?? ""}`} disabled={busy || rest.disabled} {...rest}>
      {busy ? <Loader2 size={16} className="spin" aria-hidden /> : Icon && <Icon size={16} aria-hidden />}
      {children}
    </button>
  );
}

export function Chip({ tone, children, icon: Icon }: { tone?: "ok" | "warn" | "danger" | "info" | "accent"; children: ReactNode; icon?: LucideIcon }) {
  return (
    <span className={`chip ${tone ?? ""}`}>
      {Icon && <Icon size={12} aria-hidden />}
      {children}
    </span>
  );
}

const STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "info" | "accent" | undefined> = {
  pending: "warn", approved: "info", executed: "ok", rejected: "danger", expired: undefined, cancelled: undefined, failed: "danger",
  live_verified: "ok", sandbox_verified: "info", configured: "accent", not_configured: undefined, failing: "danger",
  live: "ok", sandbox: "info", disabled: undefined,
  draft: undefined, pending_approval: "warn", running: "info", completed: "ok", paused: "warn", published: "ok", scheduled: "info",
  open: "info", pending_human: "warn", closed: undefined, resolved: "ok", assigned: "info",
  sent: "ok", delivered: "ok", read: "ok", blocked: "danger", dry_run: "info", queued: "warn", received: undefined,
  granted: "ok", revoked: "danger", none: undefined,
  low: undefined, medium: "info", high: "warn", critical: "danger",
  succeeded: "ok", awaiting_approval: "warn", created_paused: "info", active: "ok",
  new: undefined, qualified: "info", won: "ok", lost: "danger", customer: "ok",
  proposed: undefined, built: "accent", imported: "info", sandbox_tested: "info",
  enabled: "ok", archived: undefined, verified: "ok", connected: "info", error: "danger",
};
export function Status({ value }: { value: string | null | undefined }) {
  const v = value ?? "none";
  return <Chip tone={STATUS_TONE[v]}>{v.replace(/_/g, " ")}</Chip>;
}

export function Card({ title, icon: Icon, actions, children, flat }: { title?: ReactNode; icon?: LucideIcon; actions?: ReactNode; children: ReactNode; flat?: boolean }) {
  return (
    <section className={`card ${flat ? "flat" : ""}`}>
      {(title || actions) && (
        <div className="head">
          {Icon && <Icon size={18} className="muted" aria-hidden />}
          {title && <h2>{title}</h2>}
          <span className="grow" />
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Stat({ icon: Icon, label, value, tone }: { icon: LucideIcon; label: string; value: ReactNode; tone?: string }) {
  return (
    <div className="card stat">
      <span className="k">
        <Icon size={14} aria-hidden /> {label}
      </span>
      <span className="v" style={tone ? { color: `var(--${tone})` } : undefined}>
        {value}
      </span>
    </div>
  );
}

export function Empty({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return (
    <div className="empty">
      <Icon size={28} aria-hidden />
      <span>{text}</span>
    </div>
  );
}

export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : "Details"}>
        <div className="row">
          <h2 style={{ flex: 1 }}>{title}</h2>
          <IconButton icon={X} label="Close" onClick={onClose} />
        </div>
        {children}
      </aside>
    </>
  );
}

export function Confirm({
  open,
  title,
  body,
  confirm,
  tone,
  onCancel,
  onConfirm,
}: { open: boolean; title: string; body?: ReactNode; confirm: string; tone?: "danger" | "primary"; onCancel: () => void; onConfirm: () => void }) {
  if (!open) return null;
  return (
    <>
      <div className="scrim" onClick={onCancel} />
      <div className="dialog" role="alertdialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {body && <div className="muted">{body}</div>}
        <div className="row end">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} onClick={onConfirm} autoFocus>
            {confirm}
          </Button>
        </div>
      </div>
    </>
  );
}

export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string; icon?: LucideIcon }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} className={value === o.value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.icon && <o.icon size={14} aria-hidden />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* Toasts */
type Tone = "ok" | "warn" | "danger" | "info" | undefined;
interface Toast {
  id: number;
  text: string;
  tone: Tone;
}
const ToastCtx = createContext<(text: string, tone?: Tone) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone?: Tone) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x, { id, text, tone }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 4200);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.tone ?? ""}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

/** Runs an API action and reports the outcome: done, sent for approval, policy block, or error. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, ok = "Done"): Promise<T | undefined> => {
      setBusy(true);
      try {
        const r = await fn();
        if (isApprovalPending(r)) toast("Sent for approval", "info");
        else toast(ok, "ok");
        return r;
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.isPolicy) toast(`Blocked: ${POLICY_TEXT[e.code] ?? e.message}`, "warn");
          else if (e.status === 403) toast(`Not allowed: ${e.message}`, "danger");
          else if (e.status === 409) toast(e.message, "warn");
          else toast(e.message, "danger");
        } else toast("Network error", "danger");
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );
  return { run, busy };
}

/** Simple data loader with reload. */
export function useLoad<T>(fn: (() => Promise<T>) | null, deps: unknown[]): { data: T | undefined; error: ApiError | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!fn) return;
    let live = true;
    setLoading(true);
    fn()
      .then((d) => live && (setData(d), setError(null)))
      .catch((e) => live && setError(e instanceof ApiError ? e : new ApiError(0, "network", "Network error")))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, error, loading, reload: () => setN((x) => x + 1) };
}

export function LoadState({ loading, error, children }: { loading: boolean; error: ApiError | null; children: ReactNode }) {
  if (error) {
    const unavailable = error.status === 404;
    return <div className="empty">{unavailable ? "Not available yet" : error.message}</div>;
  }
  if (loading) return <div className="empty"><Loader2 className="spin" size={22} aria-label="Loading" /></div>;
  return <>{children}</>;
}

export const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
export const fmtMoney = (minor?: number | null, currency = "INR") =>
  minor == null ? "—" : new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: 0 }).format(minor / 100);
