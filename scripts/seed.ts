/**
 * First-run bootstrap: creates the first superadmin (and optionally one brand).
 * Uses the owner connection because no superadmin exists yet to authorise it.
 *
 *   SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='...' [SEED_BRAND_SLUG=mikxx SEED_BRAND_NAME=Mikxx] \
 *   DATABASE_OWNER_URL=postgres://mikxx_owner:...@host/mikxx npm run db:seed
 *
 * Idempotent: an existing user or brand is left as is. Nothing is activated: every
 * integration starts disabled and the ad budget starts at zero.
 */
import pg from "pg";
import { hashPassword } from "@mikxx/core";

async function main() {
  const url = process.env.DATABASE_OWNER_URL;
  const email = process.env.SEED_ADMIN_EMAIL;
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!url || !email || !password) throw new Error("Set DATABASE_OWNER_URL, SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query("SELECT id FROM users WHERE email = $1", [email]);
    let userId: string;
    if (existing.rowCount) {
      userId = existing.rows[0].id;
      console.log(`superadmin ${email} already exists`);
    } else {
      const r = await client.query("INSERT INTO users (email, name, password_hash, is_superadmin) VALUES ($1,$2,$3,true) RETURNING id", [
        email,
        email.split("@")[0],
        hashPassword(password),
      ]);
      userId = r.rows[0].id;
      await client.query("INSERT INTO audit_log (actor_kind, action, target_type, target_id) VALUES ('system','user.seeded_superadmin','user',$1)", [userId]);
      console.log(`created superadmin ${email}`);
    }
    const slug = process.env.SEED_BRAND_SLUG;
    if (slug) {
      const b = await client.query("SELECT id FROM brands WHERE slug = $1", [slug]);
      if (b.rowCount) {
        console.log(`brand ${slug} already exists`);
      } else {
        const r = await client.query("INSERT INTO brands (slug, name, website_url) VALUES ($1,$2,$3) RETURNING id", [
          slug,
          process.env.SEED_BRAND_NAME ?? slug,
          process.env.SEED_BRAND_URL ?? null,
        ]);
        const brandId = r.rows[0].id;
        for (const p of ["whatsapp", "meta_graph", "meta_marketing", "anthropic"]) {
          await client.query("INSERT INTO integrations (brand_id, provider) VALUES ($1,$2)", [brandId, p]);
        }
        await client.query("INSERT INTO ad_budgets (brand_id) VALUES ($1)", [brandId]);
        await client.query("INSERT INTO brand_memberships (user_id, brand_id, role) VALUES ($1,$2,'brand_admin')", [userId, brandId]);
        await client.query("INSERT INTO audit_log (brand_id, actor_kind, action, target_type, target_id) VALUES ($1,'system','brand.seeded','brand',$2)", [brandId, brandId]);
        console.log(`created brand ${slug} (all integrations disabled, ad budget 0)`);
      }
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
