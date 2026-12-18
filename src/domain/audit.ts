/** Audit log + moderation events — every admin action is recorded. */
import { getDb } from "../db";
import { auditLog, moderationEvents } from "../db/schema";
import { randomId, now } from "../lib/core";

export function audit(actor: string, action: string, entity: string, entityId: string, meta?: unknown): void {
  getDb()
    .insert(auditLog)
    .values({
      id: randomId(16),
      actor,
      action,
      entity,
      entityId,
      meta: meta === undefined ? null : JSON.stringify(meta),
      createdAt: now(),
    })
    .run();
}

export function moderationEvent(
  action: string,
  targetType: string,
  targetId: string,
  reason?: string,
  actor = "admin",
): void {
  getDb()
    .insert(moderationEvents)
    .values({
      id: randomId(16),
      action,
      targetType,
      targetId,
      actor,
      reason: reason ?? null,
      createdAt: now(),
    })
    .run();
}
