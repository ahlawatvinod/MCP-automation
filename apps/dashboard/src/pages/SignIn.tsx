import { ArrowRight, Lock, Mail } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, post, setToken } from "../api.ts";
import { Button, Field } from "../ui.tsx";

export function SignInPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await post<{ token: string }>("/v1/auth/login", { email, password });
      setToken(r.token);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? "Too many attempts. Wait a minute." : "Wrong email or password");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="signin">
      <form className="card" onSubmit={submit} aria-label="Sign in">
        <div className="logo" aria-hidden>
          M
        </div>
        <h1>Mikxx</h1>
        <Field label="Email" type="email" icon={Mail} autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Field label="Password" type="password" icon={Lock} autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        {error && (
          <div className="chip danger" role="alert" style={{ alignSelf: "flex-start" }}>
            {error}
          </div>
        )}
        <Button type="submit" variant="primary" icon={ArrowRight} busy={busy}>
          Sign in
        </Button>
      </form>
    </main>
  );
}
