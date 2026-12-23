import { createServer } from "./api.js";
import { createBot } from "./bot/telegram.js";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";
import { startHousekeeping } from "./housekeeping.js";
import { createLogger, safeError } from "./log.js";
import { createInterpreter } from "./nlu/ai.js";
import { backupStorage, imageStorage } from "./storage.js";

let config;
try { config = loadConfig(); } catch (error) { console.error((error as Error).message); process.exit(1); }
const log = createLogger(config.LOG_LEVEL);
process.on("unhandledRejection", (error) => log.error({ error: safeError(error) }, "Unhandled rejection"));
process.on("uncaughtException", (error) => { log.fatal({ error: safeError(error) }, "Uncaught exception"); process.exit(1); });

const pool = createPool(config);
pool.on("error", (error) => log.warn({ error: safeError(error) }, "A database connection was lost")); // The pool replaces it.
const storage = imageStorage(config), backups = backupStorage(config);
const applied = await migrate(pool);
if (applied.length) log.info({ applied }, "Database updated");

const bot = createBot({ config, pool, storage, log, interpret: config.ai && createInterpreter(config.ai, log) });
const server = await createServer({ config, pool, storage, log, onUpdate: config.mode === "webhook" ? bot.handle : undefined });
await server.listen({ port: config.PORT, host: "0.0.0.0" });
const stopHousekeeping = startHousekeeping({ pool, storage, backups, log });
if (!backups) log.warn("Automatic backups are off. Set BACKUP_S3_BUCKET to turn them on.");

let stopping = false;
/** Keeps trying, so the API stays available while Telegram cannot be reached. A wrong token stops the service. */
async function connect() {
  for (let wait = 2; !stopping; wait = Math.min(60, wait * 2)) {
    try {
      const me = await bot.start();
      return log.info({ bot: me.username, mode: config!.mode }, "The bot is ready");
    } catch (error) {
      log.error({ error: safeError(error) }, "Could not connect to Telegram");
      if ([401, 404].includes((error as { error_code?: number }).error_code ?? 0)) { log.fatal("Telegram does not accept TELEGRAM_BOT_TOKEN. Check it with @BotFather."); process.exit(1); }
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
    }
  }
}
void connect();

for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
  if (stopping) return;
  stopping = true;
  log.info("Stopping");
  void (async () => {
    stopHousekeeping();
    await Promise.all([bot.stop(), server.close()]);
    await pool.end();
    process.exit(0);
  })().catch(() => process.exit(1));
});
