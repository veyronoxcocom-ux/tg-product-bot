import { parseArgs } from "node:util";
import { folderStorage } from "../backup.js";
import { loadConfig } from "../config.js";
import { createPool } from "../db.js";
import { backupStorage, imageStorage } from "../storage.js";

/** Shared by the commands: settings, database, and where backups live. */
export async function command(run: (tools: { pool: ReturnType<typeof createPool>; images: ReturnType<typeof imageStorage>; backups: ReturnType<typeof folderStorage>; key?: string; replace: boolean }) => Promise<string>) {
  let pool: ReturnType<typeof createPool> | undefined;
  try {
    const { values } = parseArgs({ options: { folder: { type: "string" }, backup: { type: "string" }, replace: { type: "boolean", default: false } } });
    const config = loadConfig();
    pool = createPool(config);
    const backups = values.folder ? folderStorage(values.folder) : backupStorage(config);
    const needed = () => { throw new Error("Say where backups are kept: set BACKUP_S3_BUCKET, or add --folder ./backups"); };
    console.log(await run({ pool, images: imageStorage(config), backups: backups ?? { put: needed, get: needed, remove: needed }, key: values.backup, replace: values.replace }));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
