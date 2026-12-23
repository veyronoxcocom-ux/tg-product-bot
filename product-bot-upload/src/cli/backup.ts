import { createBackup } from "../backup.js";
import { command } from "./setup.js";

await command(async ({ pool, images, backups }) => {
  const { key, products, newImages, missingImages } = await createBackup(pool, images, backups);
  return `Saved ${key}: ${products} products, ${newImages} new photos.${missingImages.length ? `\nNot found in storage:\n  ${missingImages.join("\n  ")}` : ""}`;
});
