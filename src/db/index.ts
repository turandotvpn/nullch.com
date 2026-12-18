/**
 * Database lifecycle: open SQLite (WAL), apply ordered SQL migrations, seed
 * boards if empty. Accepts an existing Database so tests can use :memory:.
 */
import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { readdirSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as schema from "./schema";

export type Db = BunSQLiteDatabase<typeof schema> & {
  $client: Database;
};

let current: Db | null = null;

export function getDb(): Db {
  if (!current) throw new Error("database not initialized — call initDb() first");
  return current;
}

export function initDb(dbPath: string, opts: { readonly?: boolean } = {}): Db {
  if (!opts.readonly) {
    const dir = dbPath.includes(":memory:") ? null : join(dbPath, "..");
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const raw = new Database(dbPath);
  raw.exec("PRAGMA journal_mode = WAL;");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec("PRAGMA busy_timeout = 5000;");
  raw.exec("PRAGMA synchronous = NORMAL;");

  applyMigrations(raw);

  const db = drizzle(raw, { schema }) as Db;
  current = db;
  return db;
}

export function closeDb(): void {
  current?.$client.close();
  current = null;
}

/** For tests: inject a pre-built drizzle instance. */
export function setDb(db: Db): void {
  current = db;
}

const MIGRATIONS_DIR = join(import.meta.dir, "migrations");

export function applyMigrations(raw: Database): void {
  raw.exec(
    `CREATE TABLE IF NOT EXISTS __migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`,
  );
  const appliedRows = raw.query<{ name: string }, []>("SELECT name FROM __migrations").all();
  const applied = new Set(appliedRows.map((r) => r.name));

  if (!existsSync(MIGRATIONS_DIR)) return;
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort(); // numeric-prefix ordering: 0001_..., 0002_...

  for (const file of files) {
    if (applied.has(file)) continue;
    const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const tx = raw.transaction(() => {
      raw.exec(sqlText);
      raw.query("INSERT INTO __migrations (name, applied_at) VALUES (?, ?)").run(
        file,
        Date.now(),
      );
    });
    tx();
  }
}
