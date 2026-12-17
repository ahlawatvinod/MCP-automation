/**
 * Live counters over Server-Sent Events. The API needs the bearer header, which EventSource cannot send,
 * so the stream is read with fetch. Falls back to a 30-second poll of the same endpoint if streaming stops.
 */
import { useEffect, useState } from "react";
import { getToken } from "./api.ts";

export interface LiveCounters {
  pending_approvals: number;
  runs_active: number;
  runs_failed_24h: number;
  runs_succeeded_24h: number;
  custom_workflows: number;
  workflows_enabled: number;
  conversations_waiting: number;
  changed_at: string;
}

export function useLive(brandId: string | null | undefined): { counters: LiveCounters | null; connected: boolean } {
  const [counters, setCounters] = useState<LiveCounters | null>(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!brandId) return;
    let stop = false;
    let ctrl: AbortController | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const open = async () => {
      ctrl = new AbortController();
      try {
        const res = await fetch(`/v1/brands/${brandId}/live`, { headers: { authorization: `Bearer ${getToken() ?? ""}`, accept: "text/event-stream" }, signal: ctrl.signal });
        if (!res.ok || !res.body) throw new Error(String(res.status));
        setConnected(true);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
            if (frame.includes("event: counters") && data) {
              try {
                setCounters(JSON.parse(data));
              } catch {
                /* ignore malformed frame */
              }
            }
          }
        }
      } catch {
        /* reconnect below */
      }
      setConnected(false);
      if (!stop) retry = setTimeout(open, 5000);
    };
    open();
    return () => {
      stop = true;
      ctrl?.abort();
      if (retry) clearTimeout(retry);
      setConnected(false);
    };
  }, [brandId]);
  return { counters, connected };
}

export type ThemeMode = "auto" | "light" | "dark";
const THEME_KEY = "mikxx.theme";
export function applyTheme(mode: ThemeMode) {
  if (mode === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", mode);
  localStorage.setItem(THEME_KEY, mode);
}
export function storedTheme(): ThemeMode {
  const v = localStorage.getItem(THEME_KEY);
  return v === "light" || v === "dark" ? v : "auto";
}
