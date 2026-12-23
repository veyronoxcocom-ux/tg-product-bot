import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type Pool, inTransaction, migrate } from "./db.js";
import { type Storage, imageType } from "./storage.js";

/** Parents before children, so everything can be put back in this order. */
const TABLES = ["categories", "products", "product_images", "product_changes", "conversations"] as const;
const KEEP = 30;
interface Backup { version: 1; createdAt: string; migrations: string[]; tables: Record<(typeof TABLES)[number], Record<string, unknown>[]> }

/** A folder that behaves like image storage, for keeping a backup on your own computer. */
export function folderStorage(root: string): Storage {
  const missing = (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; };
  return {
    put: async (key, body) => { const path = join(root, key); await mkdir(dirname(path), { recursive: true }); await writeFile(path, body); },
    get: (key) => readFile(join(root, key)).catch(missing),
    remove: (key) => rm(join(root, key), { force: true }),
  };
}

/** Saves the database and any photos that are not in the backup yet. Everything is read from one moment in time. */
export async function createBackup(pool: Pool, images: Storage, target: Storage): Promise<{ key: string; products: number; newImages: number; missingImages: string[] }> {
  const backup = await inTransaction(pool, async (db): Promise<Backup> => {
    const tables = {} as Backup["tables"];
    for (const table of TABLES) tables[table] = (await db.query<{ row: Record<string, unknown> }>(`select to_jsonb(t) - 'name_key' as row from ${table} t`)).rows.map((item) => item.row);
    const migrations = (await db.query<{ name: string }>("select name from schema_migrations order by name")).rows.map((row) => row.name);
    return { version: 1, createdAt: new Date().toISOString(), migrations, tables };
  }, "isolation level repeatable read read only");

  const known = new Set<string>(JSON.parse(Buffer.from((await target.get("images.json")) ?? Buffer.from("[]")).toString()) as string[]);
  const missingImages: string[] = [], wanted = backup.tables.product_images.map((row) => String(row.storage_key));
  let newImages = 0;
  for (const key of wanted.filter((item) => !known.has(item))) {
    const bytes = await images.get(key);
    if (!bytes) { missingImages.push(key); continue; }
    await target.put(`images/${key}`, bytes, imageType(bytes)?.mime ?? "application/octet-stream");
    known.add(key);
    newImages++;
  }
  // Written after the photos, so a listed backup is always complete.
  const key = `database/${backup.createdAt.replace(/[:.]/g, "-")}.json.gz`;
  await target.put(key, gzipSync(JSON.stringify(backup)), "application/gzip");
  await target.put("images.json", Buffer.from(JSON.stringify([...known])), "application/json");
  const list = [...await listBackups(target), key];
  await target.put("backups.json", Buffer.from(JSON.stringify(list.slice(-KEEP))), "application/json");
  for (const old of list.slice(0, -KEEP)) await target.remove(old);
  return { key, products: backup.tables.products.length, newImages, missingImages };
}

export async function listBackups(target: Storage): Promise<string[]> {
  const file = await target.get("backups.json");
  return file ? JSON.parse(Buffer.from(file).toString()) as string[] : [];
}

/** Puts a backup into an empty database, or over an existing one with `replace`. All or nothing. */
export async function restoreBackup(pool: Pool, images: Storage, source: Storage, options: { key?: string; replace?: boolean } = {}) {
  const key = options.key ?? (await listBackups(source)).at(-1);
  const file = key && await source.get(key);
  if (!key || !file) throw new Error(key ? `Backup ${key} was not found.` : "There are no backups here.");
  const backup = JSON.parse(gunzipSync(file).toString()) as Backup;
  await migrate(pool);
  await inTransaction(pool, async (db) => {
    const used = (await db.query<{ used: boolean }>("select exists (select 1 from products) or exists (select 1 from categories) as used")).rows[0]!.used;
    if (used && !options.replace) throw new Error("This database already has products. Add --replace to overwrite them with the backup.");
    await db.query(`truncate ${TABLES.join(", ")}`);
    for (const table of TABLES) {
      const columns = (await db.query<{ name: string }>("select column_name as name from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position", [table])).rows.map((row) => row.name).join(", ");
      const rows = table === "categories" ? [...backup.tables[table]].sort((a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null)) : backup.tables[table];
      for (let i = 0; i < rows.length; i += 500) await db.query(`insert into ${table} (${columns}) overriding system value select ${columns} from jsonb_populate_recordset(null::${table}, $1::jsonb)`, [JSON.stringify(rows.slice(i, i + 500))]);
    }
    for (const table of ["categories", "products", "product_changes"]) await db.query(`select setval(pg_get_serial_sequence('${table}', 'id'), greatest((select coalesce(max(id), 0) from ${table}) + 1, ${table === "products" ? 1001 : 1}), false)`);
  });
  let restored = 0;
  const missingImages: string[] = [];
  for (const row of backup.tables.product_images) {
    const name = String(row.storage_key);
    if (await images.get(name)) continue;
    const bytes = await source.get(`images/${name}`);
    if (!bytes) { missingImages.push(name); continue; }
    await images.put(name, bytes, String(row.mime));
    restored++;
  }
  return { key, createdAt: backup.createdAt, products: backup.tables.products.length, restoredImages: restored, missingImages };
}
