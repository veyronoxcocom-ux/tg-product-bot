import { restoreBackup } from "../backup.js";
import { command } from "./setup.js";

await command(async ({ pool, images, backups, key, replace }) => {
  const result = await restoreBackup(pool, images, backups, { key, replace });
  return `Restored ${result.key}: ${result.products} products, ${result.restoredImages} photos put back.${result.missingImages.length ? `\nNot in the backup:\n  ${result.missingImages.join("\n  ")}` : ""}`;
});
