/**
 * Boards — the catalog is data, not code. Seeded from seeds/boards.json,
 * extendable at runtime via admin API.
 */
import { asc, eq, and, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "../db";
import { boards, threads } from "../db/schema";
import { now } from "../lib/core";

export interface Board {
  slug: string;
  title: string;
  description: string;
  tagline: string;
  category: string;
  sortOrder: number;
  isActive: boolean;
  threadsPerPage: number;
}

interface BoardRow {
  slug: string;
  title: string;
  description: string;
  tagline: string;
  category: string;
  sortOrder: number;
  isActive: number;
  threadsPerPage: number;
  createdAt: number | null;
}

const toBoard = (r: BoardRow): Board => ({
  slug: r.slug,
  title: r.title,
  description: r.description,
  tagline: r.tagline,
  category: r.category,
  sortOrder: r.sortOrder,
  isActive: r.isActive === 1,
  threadsPerPage: r.threadsPerPage,
});

export function listBoards(includeInactive = false): Board[] {
  const db = getDb();
  const rows = includeInactive
    ? (db.select().from(boards).orderBy(asc(boards.sortOrder)).all() as BoardRow[])
    : (db.select().from(boards).where(eq(boards.isActive, 1)).orderBy(asc(boards.sortOrder)).all() as BoardRow[]);
  return rows.map(toBoard);
}

export function getBoard(slug: string, includeInactive = false): Board | null {
  const row = getDb().select().from(boards).where(eq(boards.slug, slug)).get() as BoardRow | undefined;
  if (!row) return null;
  const board = toBoard(row);
  if (!board.isActive && !includeInactive) return null;
  return board;
}

export interface CreateBoardInput {
  slug: string;
  title: string;
  description?: string;
  tagline?: string;
  category?: string;
  sortOrder?: number;
  threadsPerPage?: number;
}

const SLUG_RE = /^[a-z0-9]{1,16}$/;

export function createBoard(input: CreateBoardInput): Board | { error: string } {
  if (!SLUG_RE.test(input.slug)) {
    return { error: "Board slug must be 1–16 chars of [a-z0-9]." };
  }
  if (getBoard(input.slug, true)) return { error: "Board already exists." };
  getDb()
    .insert(boards)
    .values({
      slug: input.slug,
      title: input.title.slice(0, 80),
      description: (input.description ?? "").slice(0, 300),
      tagline: (input.tagline ?? "").slice(0, 120),
      category: (input.category ?? "general").slice(0, 32),
      sortOrder: input.sortOrder ?? 500,
      threadsPerPage: input.threadsPerPage ?? 15,
      createdAt: now(),
    })
    .run();
  return getBoard(input.slug)!;
}

export function boardThreadCount(slug: string): number {
  const row = getDb()
    .select({ n: sql<number>`count(*)` })
    .from(threads)
    .where(and(eq(threads.boardSlug, slug), sql`threads.deleted_at IS NULL`))
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}

export function seedBoardsIfEmpty(seedPath?: string): number {
  const existing = getDb().select({ n: sql<number>`count(*)` }).from(boards).get() as { n: number };
  if (existing.n > 0) return 0;
  const path = seedPath ?? join(import.meta.dir, "..", "db", "seeds", "boards.json");
  const data = JSON.parse(readFileSync(path, "utf8")) as { boards: CreateBoardInput[] };
  let seeded = 0;
  for (const b of data.boards) {
    const res = createBoard(b);
    if (!("error" in res)) seeded++;
  }
  return seeded;
}
