import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Config } from "./config.js";

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

/** Anything that can run a query: the pool, or one connection inside a transaction. */
export type Db = Pick<pg.ClientBase, "query">;
export type Pool = pg.Pool;

export function createPool(config: Pick<Config, "DATABASE_URL" | "DATABASE_CA_CERT">): Pool {
  const address = new URL(config.DATABASE_URL);
  const local = ["localhost", "127.0.0.1", "db", "postgres"].includes(address.hostname);
  address.searchParams.delete("sslmode");
  return new pg.Pool({
    connectionString: address.href,
    // Always encrypted outside this machine. With DATABASE_CA_CERT the server's identity is checked as well.
    ssl: local ? false : config.DATABASE_CA_CERT ? { ca: config.DATABASE_CA_CERT.replace(/\\n/g, "\n") } : { rejectUnauthorized: false },
    max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
  });
}

export async function inTransaction<T>(pool: Pool, run: (db: pg.PoolClient) => Promise<T>, isolation = ""): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`begin ${isolation}`);
    const result = await run(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch((failure: Error) => { broken = failure; });
    throw error;
  } finally {
    client.release(broken);
  }
}

const isLostConnection = (error: unknown) => {
  const { code = "", message = "" } = (error ?? {}) as { code?: string; message?: string };
  return /^(08|57P|53)/.test(code) || /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)/.test(code) || /connection terminated|timeout exceeded when trying to connect/i.test(message);
};
export { isLostConnection };

/** Applies the numbered files in /migrations that have not run yet. Safe when two copies start together. */
export async function migrate(pool: Pool): Promise<string[]> {
  const folder = fileURLToPath(new URL("../migrations/", import.meta.url));
  const files = (await readdir(folder)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  return inTransaction(pool, async (db) => {
    await db.query("select pg_advisory_xact_lock(727001)");
    await db.query("create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    await db.query("alter table schema_migrations enable row level security");
    const done = new Set((await db.query<{ name: string }>("select name from schema_migrations")).rows.map((row) => row.name));
    const applied: string[] = [];
    for (const name of files.filter((file) => !done.has(file))) {
      await db.query(await readFile(folder + name, "utf8"));
      await db.query("insert into schema_migrations (name) values ($1)", [name]);
      applied.push(name);
    }
    return applied;
  });
}
