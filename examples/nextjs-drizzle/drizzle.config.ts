import { defineConfig } from "drizzle-kit";

// drizzle-kit generates SQL migrations for the SQLite dialect into ./drizzle.
// Apply them with the RattleDB CLI, e.g. `rattledb app.rdb < drizzle/0000_*.sql`,
// or run them through the driver in a setup script.
export default defineConfig({
  dialect: "sqlite",
  schema: "./db/schema.ts",
  out: "./drizzle",
});
