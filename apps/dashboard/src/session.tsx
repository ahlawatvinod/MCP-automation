import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { get, getToken, onAuthChange, setToken } from "./api.ts";

export interface Me {
  kind: "user";
  id: string;
  email: string;
  name: string;
  is_superadmin: boolean;
  brands: { brand_id: string; role: string; slug: string; name: string }[];
}
export interface Brand {
  id: string;
  slug: string;
  name: string;
  status: string;
  website_url?: string | null;
}

interface Session {
  me: Me | null;
  brands: Brand[];
  brandId: string | null;
  brand: Brand | null;
  role: string | null;
  setBrandId: (id: string) => void;
  signOut: () => void;
  refresh: () => void;
}

const Ctx = createContext<Session | null>(null);
const BRAND_KEY = "mikxx.brand";

export function SessionProvider({ children }: { children: ReactNode }) {
  const [tok, setTok] = useState(getToken());
  const [me, setMe] = useState<Me | null>(null);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [brandId, setBrandIdState] = useState<string | null>(sessionStorage.getItem(BRAND_KEY));
  const [n, setN] = useState(0);

  useEffect(() => onAuthChange(() => setTok(getToken())), []);
  useEffect(() => {
    if (!tok) {
      setMe(null);
      setBrands([]);
      return;
    }
    Promise.all([get<Me>("/v1/me"), get<{ items: Brand[] }>("/v1/brands")])
      .then(([m, b]) => {
        setMe(m);
        setBrands(b.items);
        setBrandIdState((cur) => (cur && b.items.some((x) => x.id === cur) ? cur : (b.items[0]?.id ?? null)));
      })
      .catch(() => setToken(null));
  }, [tok, n]);

  const setBrandId = (id: string) => {
    sessionStorage.setItem(BRAND_KEY, id);
    setBrandIdState(id);
  };
  const brand = brands.find((x) => x.id === brandId) ?? null;
  const role = me?.is_superadmin ? "superadmin" : (me?.brands.find((x) => x.brand_id === brandId)?.role ?? null);

  return (
    <Ctx.Provider value={{ me, brands, brandId, brand, role, setBrandId, signOut: () => setToken(null), refresh: () => setN((x) => x + 1) }}>
      {children}
    </Ctx.Provider>
  );
}

export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("SessionProvider missing");
  return s;
}

/** Brand id for brand-scoped pages (pages render only once one is selected). */
export function useBrand(): string {
  const { brandId } = useSession();
  return brandId ?? "";
}

export function can(role: string | null, what: "decide" | "write" | "admin"): boolean {
  if (role === "superadmin") return true;
  if (what === "decide") return role === "approver" || role === "brand_admin";
  if (what === "admin") return role === "brand_admin";
  return role === "brand_admin" || role === "marketer" || role === "support_agent";
}
