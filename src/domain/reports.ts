/** Abuse reports — light-touch moderation intake (docs/security-model.md). */
import { desc, eq } from "drizzle-orm";
import { getDb } from "../db";
import { reports } from "../db/schema";
import { now, randomId } from "../lib/core";

export function createReport(input: {
  postId?: string | null;
  threadId?: string | null;
  reason: string;
  reporterId?: string | null;
}): { ok: true; id: string } | { ok: false; code: string; message: string } {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 1000) {
    return { ok: false, code: "validation_error", message: "Reason must be 3–1000 characters." };
  }
  if (!input.postId && !input.threadId) {
    return { ok: false, code: "validation_error", message: "post_id or thread_id is required." };
  }
  const id = randomId(12);
  getDb()
    .insert(reports)
    .values({
      id,
      postId: input.postId ?? null,
      threadId: input.threadId ?? null,
      reason,
      reporterId: input.reporterId ?? null,
      status: "open",
      createdAt: now(),
    })
    .run();
  return { ok: true, id };
}

export function listReports(status?: string) {
  const db = getDb();
  const rows = status
    ? db.select().from(reports).where(eq(reports.status, status)).orderBy(desc(reports.createdAt)).all()
    : db.select().from(reports).orderBy(desc(reports.createdAt)).all();
  return rows;
}

export function resolveReport(id: string, outcome: "resolved" | "dismissed"): boolean {
  const res = getDb()
    .update(reports)
    .set({ status: outcome, resolvedAt: now() })
    .where(eq(reports.id, id))
    .returning({ id: reports.id })
    .all();
  return res.length === 1;
}
