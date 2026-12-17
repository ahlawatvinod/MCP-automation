import { migrate } from "../../scripts/migrate.ts";

/** Applies migrations to the test database once per run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_OWNER_URL ?? "postgres://mikxx_owner:dev_owner_pw@localhost:5432/mikxx_test";
  await migrate(url, () => undefined);
}
