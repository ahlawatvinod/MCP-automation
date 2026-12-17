import { ArrowRight, Lock, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, post } from "../../api.ts";
import { Button, Field } from "../../ui.tsx";

/** Public page behind the one-time invite link (/invite#token=...). Sets the password. */
export function InvitePage() {
  // The token travels in the URL fragment; read it once and drop it from the address bar.
  const [token] = useState(() => {
    const t = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
    if (t) window.history.replaceState(null, "", "/invite");
    return t;
  });
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pw !== pw2) return setError("Passwords differ");
    setBusy(true);
    setError("");
    try {
      const r = await post<{ email: string }>("/v1/auth/invite/accept", { token, password: pw });
      setDone(r.email);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? "Too many attempts. Wait a minute." : err instanceof ApiError ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <form className="card" onSubmit={submit} aria-label="Accept invitation">
        <div className="logo" aria-hidden>
          <UserPlus size={22} />
        </div>
        <h1>Mikxx</h1>
        {done ? (
          <>
            <div className="chip ok" role="status" style={{ alignSelf: "flex-start" }}>
              {done}
            </div>
            <Button variant="primary" icon={ArrowRight} onClick={() => window.location.assign("/")}>
              Sign in
            </Button>
          </>
        ) : !token ? (
          <div className="chip danger" role="alert" style={{ alignSelf: "flex-start" }}>
            Link incomplete
          </div>
        ) : (
          <>
            <Field label="New password (12+)" type="password" icon={Lock} autoComplete="new-password" minLength={12} required value={pw} onChange={(e) => setPw(e.target.value)} />
            <Field label="Repeat password" type="password" icon={Lock} autoComplete="new-password" minLength={12} required value={pw2} onChange={(e) => setPw2(e.target.value)} />
            {error && (
              <div className="chip danger" role="alert" style={{ alignSelf: "flex-start" }}>
                {error}
              </div>
            )}
            <Button type="submit" variant="primary" icon={ArrowRight} busy={busy}>
              Activate
            </Button>
          </>
        )}
      </form>
    </main>
  );
}
