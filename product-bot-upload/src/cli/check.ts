import { randomUUID } from "node:crypto";
import { loadConfig } from "../config.js";
import { createPool } from "../db.js";
import { hideToken } from "../log.js";
import { backupStorage, imageStorage } from "../storage.js";

/** Tries every connection the service needs, so a wrong setting shows up before going live. Changes nothing. */
let config;
try { config = loadConfig(); } catch (error) { console.error((error as Error).message); process.exit(1); }
let failed = false;
const check = async (name: string, run: () => Promise<string>) => {
  try { console.log(`OK      ${name}: ${await run()}`); } catch (error) { failed = true; console.log(`FAILED  ${name}: ${hideToken((error as Error).message)}`); }
};

await check("Telegram", async () => {
  const answer = await (await fetch(`${config.TELEGRAM_API_ROOT}/bot${config.TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(15_000) })).json() as { ok: boolean; result?: { username: string }; description?: string };
  if (!answer.ok) throw new Error(`the token was not accepted (${answer.description})`);
  return `@${answer.result!.username}`;
});
await check("Database", async () => {
  const pool = createPool(config);
  try {
    const row = (await pool.query<{ version: string; trgm: boolean }>("select current_setting('server_version') as version, exists (select 1 from pg_available_extensions where name = 'pg_trgm') as trgm")).rows[0]!;
    if (!row.trgm) throw new Error("the pg_trgm extension is not available");
    if (Number.parseInt(row.version, 10) < 15) throw new Error(`PostgreSQL 15 or newer is needed, this is ${row.version}`);
    return `PostgreSQL ${row.version}`;
  } finally { await pool.end(); }
});
const key = `check/${randomUUID()}.png`, body = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const images = imageStorage(config);
await check("Photo storage", async () => {
  await images.put(key, body, "image/png");
  if (!body.equals(Buffer.from((await images.get(key)) ?? []))) throw new Error("a test photo did not come back unchanged");
  return `bucket ${config.S3_BUCKET}`;
});
await check("Public photo address", async () => {
  const response = await fetch(`${config.IMAGE_PUBLIC_BASE_URL}/${key}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`answered ${response.status}. Is the bucket public, and is IMAGE_PUBLIC_BASE_URL right?`);
  return config.IMAGE_PUBLIC_BASE_URL;
});
await images.remove(key).catch(() => {});
const backups = backupStorage(config);
if (backups) await check("Backup storage", async () => { await backups.put(key, body, "image/png"); await backups.remove(key); return `bucket ${config.BACKUP_S3_BUCKET}`; });
else console.log("NOTE    Automatic backups are off. Set BACKUP_S3_BUCKET to turn them on.");
process.exitCode = failed ? 1 : 0;
