import { Pool } from "pg";

/**
 * A plain Postgres pool for the scheduled jobs moved here from Lambda. They
 * were written against `pg` with hand-tuned SQL (batch UPDATEs with SKIP
 * LOCKED, set-based commission inserts); keeping `pg` keeps that SQL and the
 * values it returns (numeric as string, etc.) exactly as they ran in Lambda.
 * The receptionist keeps using Prisma.
 *
 * Same DATABASE_URL as Prisma. `sslmode` is taken out of the URL and SSL set
 * here instead: recent `pg` reads `sslmode=require` as "verify the
 * certificate", which RDS fails without its CA bundle. The Lambdas connected
 * with `rejectUnauthorized: false`, and so does this.
 */
const connectionString = (() => {
  const raw = process.env.DATABASE_URL ?? "";
  if (!raw) return raw;
  try {
    const url = new URL(raw);
    url.searchParams.delete("sslmode");
    url.searchParams.delete("schema");
    return url.toString();
  } catch {
    return raw;
  }
})();

export const pg = new Pool({
  connectionString,
  ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false },
  // The jobs run one at a time per kind; a few connections is plenty and
  // leaves room on a db.t4g.micro for beauta-api and Prisma.
  max: 4,
  idleTimeoutMillis: 30_000,
});
