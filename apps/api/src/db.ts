import pg from "pg";

/**
 * Tenant-scoped database access. Every query runs inside a transaction that sets
 * app.brand_id (or app.platform) with SET LOCAL, so Postgres row-level security
 * enforces isolation even if a query forgets a WHERE brand_id clause.
 */
export type Tx = pg.PoolClient;

export interface AuditEntry {
  brandId: string | null;
  actorKind: "user" | "api_key" | "workflow" | "mcp" | "system" | "webhook";
  actorId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

export class Db {
  constructor(readonly pool: pg.Pool) {}

  static connect(url: string, max = 10): Db {
    const pool = new pg.Pool({ connectionString: url, max });
    // Parse bigint/count columns as numbers when they fit (counts, minor currency units).
    pg.types.setTypeParser(20, (v) => {
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    });
    return new Db(pool);
  }

  async brand<T>(brandId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.tx(fn, [["app.brand_id", brandId]]);
  }

  async platform<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.tx(fn, [["app.platform", "on"]]);
  }

  /** No tenant context at all: only SECURITY DEFINER functions and global reads work. */
  async anonymous<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.tx(fn, []);
  }

  private async tx<T>(fn: (tx: Tx) => Promise<T>, settings: [string, string][]): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const [k, v] of settings) await client.query("SELECT set_config($1, $2, true)", [k, v]);
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export async function audit(tx: Tx, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log (brand_id, actor_kind, actor_id, action, target_type, target_id, metadata, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.brandId, e.actorKind, e.actorId ?? null, e.action, e.targetType ?? null, e.targetId ?? null, e.metadata ?? {}, e.ip ?? null],
  );
}

export async function one<T extends pg.QueryResultRow>(tx: Tx, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await tx.query<T>(sql, params);
  return r.rows[0] ?? null;
}

export async function many<T extends pg.QueryResultRow>(tx: Tx, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await tx.query<T>(sql, params)).rows;
}

export async function platformSetting<T>(tx: Tx, key: string, fallback: T): Promise<T> {
  const row = await one<{ value: T }>(tx, "SELECT value FROM platform_settings WHERE key = $1", [key]);
  return row ? row.value : fallback;
}

/**
 * Temporarily lifts a brand transaction to platform context for one approved
 * administrative step (e.g. writing brand_memberships), then restores it.
 * Only call from approval executors and superadmin routes.
 */
export async function elevated<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  const prev = (await tx.query<{ v: string | null }>("SELECT current_setting('app.platform', true) AS v")).rows[0]?.v ?? "off";
  await tx.query("SELECT set_config('app.platform', 'on', true)");
  try {
    return await fn();
  } finally {
    await tx.query("SELECT set_config('app.platform', $1, true)", [prev || "off"]);
  }
}
