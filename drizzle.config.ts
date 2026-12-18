import type { Config } from "drizzle-kit";

/**
 * Schema reference for `bun run db:generate` (drizzle-kit). Runtime migrations
 * are the ordered SQL files in src/db/migrations applied by src/db/index.ts —
 * use drizzle-kit only to DIFF schema changes into new migration files, then
 * verify the generated SQL before committing it.
 */
export default {
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  strict: false,
  verbose: true,
} satisfies Config;
