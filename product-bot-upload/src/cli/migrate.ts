import { migrate } from "../db.js";
import { command } from "./setup.js";

await command(async ({ pool }) => {
  const applied = await migrate(pool);
  return applied.length ? `Applied: ${applied.join(", ")}` : "The database is already up to date.";
});
