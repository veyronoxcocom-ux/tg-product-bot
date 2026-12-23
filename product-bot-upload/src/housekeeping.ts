import { createBackup } from "./backup.js";
import type { Pool } from "./db.js";
import { type Logger, safeError } from "./log.js";
import type { Storage } from "./storage.js";

/** Erases what has been in the trash for 30 days, and photos sent for a product that was never saved. */
export async function cleanUp(pool: Pool, storage: Storage) {
  const images = (await pool.query<{ id: string; storage_key: string }>(`
    select i.id, i.storage_key from product_images i left join products p on p.id = i.product_id
    where i.deleted_at < now() - interval '30 days' or p.deleted_at < now() - interval '30 days'
      or (i.product_id is null and i.created_at < now() - interval '7 days' and not exists (select 1 from conversations c where c.state::text like '%' || i.id || '%'))
    limit 500`)).rows;
  for (const image of images) {
    await storage.remove(image.storage_key); // The file first: if this fails, the row is still here for the next attempt.
    await pool.query("delete from product_images where id = $1", [image.id]);
  }
  const products = await pool.query("delete from products p where deleted_at < now() - interval '30 days' and not exists (select 1 from product_images i where i.product_id = p.id)");
  await pool.query("delete from processed_updates where processed_at < now() - interval '7 days'");
  return { images: images.length, products: products.rowCount ?? 0 };
}

/** Runs once a day, even with several copies of the service or after a restart. */
export function startHousekeeping({ pool, storage, backups, log }: { pool: Pool; storage: Storage; backups?: Storage; log: Logger }) {
  const daily = async (name: string, run: () => Promise<object>) => {
    try {
      const mine = await pool.query("insert into app_meta (key, value) values ($1, 'started') on conflict (key) do update set value = 'started', updated_at = now() where app_meta.updated_at < now() - interval '23 hours' returning key", [name]);
      if (!mine.rowCount) return;
      try {
        const result = await run();
        await pool.query("update app_meta set value = 'done' where key = $1", [name]);
        log.info(result, `${name} finished`);
      } catch (error) {
        await pool.query("update app_meta set value = 'failed', updated_at = now() - interval '22 hours' where key = $1", [name]); // Try again in an hour.
        throw error;
      }
    } catch (error) { log.error({ error: safeError(error) }, `${name} failed`); }
  };
  const run = async () => {
    await daily("cleanup", () => cleanUp(pool, storage));
    if (backups) await daily("backup", () => createBackup(pool, storage, backups));
  };
  void run();
  const timer = setInterval(() => void run(), 15 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
