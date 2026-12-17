import { LogOut, Monitor, Moon, Sun, UserRound } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { applyTheme, storedTheme, type ThemeMode } from "../live.ts";
import { useSession } from "../session.tsx";
import { Button, Card, Chip, Seg } from "../ui.tsx";

export function SettingsPage() {
  const { me, role, brand, signOut } = useSession();
  const [theme, setTheme] = useState<ThemeMode>(storedTheme());
  return (
    <div className="page">
      <h1>Settings</h1>
      <div className="grid cols-2">
        <Card title="Appearance" icon={Sun}>
          <Seg
            label="Theme"
            value={theme}
            onChange={(t) => {
              setTheme(t);
              applyTheme(t);
            }}
            options={[
              { value: "auto", label: "Auto", icon: Monitor },
              { value: "light", label: "Day", icon: Sun },
              { value: "dark", label: "Night", icon: Moon },
            ]}
          />
        </Card>
        <Card title="Account" icon={UserRound}>
          <div className="row">
            <span className="grow">{me?.email}</span>
            {role && <Chip>{role.replace("_", " ")}</Chip>}
          </div>
          {brand && <span className="faint">Brand · {brand.name}</span>}
          <div className="row">
            <Link to="/connections" className="btn">
              Keys and connected apps
            </Link>
            {me?.is_superadmin && (
              <Link to="/admin" className="btn">
                Platform admin
              </Link>
            )}
            <span className="grow" />
            <Button icon={LogOut} onClick={signOut}>
              Sign out
            </Button>
          </div>
        </Card>
      </div>
    </div>
  );
}
