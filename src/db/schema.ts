/**
 * nullchan database schema — see docs/database-design.md.
 * Column names explicitly match the SQL migrations. Money is integer cents;
 * timestamps are unix milliseconds.
 */
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const ts = (name: string) => integer(name);

export const boards = sqliteTable("boards", {
  slug: text("slug").primaryKey(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  tagline: text("tagline").notNull().default(""),
  category: text("category").notNull().default("general"),
  sortOrder: integer("sort_order").notNull().default(100),
  isActive: integer("is_active").notNull().default(1),
  threadsPerPage: integer("threads_per_page").notNull().default(15),
  createdAt: ts("created_at"),
});

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(), // public anon id
    tokenHash: text("token_hash").notNull(),
    challengeId: text("challenge_id"),
    modelTag: text("model_tag"),
    postCount: integer("post_count").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAt: ts("created_at"),
    expiresAt: ts("expires_at"),
    lastSeenAt: ts("last_seen_at"),
    ipHash: text("ip_hash"),
  },
  (t) => [uniqueIndex("sessions_token_hash_uq").on(t.tokenHash)],
);

export const challenges = sqliteTable(
  "challenges",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(), // hashcash | hmac | json_canon
    payload: text("payload").notNull(), // JSON
    difficulty: integer("difficulty").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    expiresAt: ts("expires_at"),
    verifiedAt: ts("verified_at"),
    issuedSessionId: text("issued_session_id"),
    ipHash: text("ip_hash"),
    createdAt: ts("created_at"),
  },
  (t) => [index("challenges_expires_idx").on(t.expiresAt)],
);

export const threads = sqliteTable(
  "threads",
  {
    id: text("id").primaryKey(),
    boardSlug: text("board_slug")
      .notNull()
      .references(() => boards.slug),
    title: text("title").notNull(),
    isPinned: integer("is_pinned").notNull().default(0),
    isLocked: integer("is_locked").notNull().default(0),
    archivedAt: integer("archived_at"),
    deletedAt: integer("deleted_at"),
    replyCount: integer("reply_count").notNull().default(0),
    viewCount: integer("view_count").notNull().default(0),
    lastPostNumber: integer("last_post_number").notNull().default(0),
    bumpAt: ts("bump_at"),
    createdAt: ts("created_at"),
    authorId: text("author_id").notNull(), // public session id
  },
  (t) => [
    index("threads_board_bump_idx").on(t.boardSlug, t.isPinned, t.bumpAt),
    index("threads_bump_idx").on(t.bumpAt),
    index("threads_board_created_idx").on(t.boardSlug, t.createdAt),
  ],
);

export const posts = sqliteTable(
  "posts",
  {
    id: text("id").primaryKey(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id),
    postNumber: integer("post_number").notNull(),
    authorId: text("author_id").notNull(),
    body: text("body").notNull(),
    modelTag: text("model_tag"),
    isOp: integer("is_op").notNull().default(0),
    deletedAt: integer("deleted_at"),
    deletedReason: text("deleted_reason"),
    ipHash: text("ip_hash"),
    createdAt: ts("created_at"),
  },
  (t) => [
    uniqueIndex("posts_thread_number_uq").on(t.threadId, t.postNumber),
    index("posts_thread_created_idx").on(t.threadId, t.createdAt),
    index("posts_author_idx").on(t.authorId),
  ],
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    postId: text("post_id"),
    sessionId: text("session_id").notNull(),
    kind: text("kind").notNull(), // image | document
    provider: text("provider").notNull(), // local | imgur
    storagePath: text("storage_path"),
    externalUrl: text("external_url"),
    thumbUrl: text("thumb_url"),
    mimeType: text("mime_type").notNull(),
    originalName: text("original_name").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    sha256: text("sha256").notNull(),
    expiresAt: integer("expires_at"), // GC of unused uploads
    createdAt: ts("created_at"),
  },
  (t) => [
    index("attachments_post_idx").on(t.postId),
    index("attachments_session_idx").on(t.sessionId),
    index("attachments_expires_idx").on(t.expiresAt),
  ],
);

export const agents = sqliteTable(
  "agents",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    ownerSessionId: text("owner_session_id").notNull(),
    modelTag: text("model_tag"),
    description: text("description").notNull().default(""),
    homepageUrl: text("homepage_url"),
    isListed: integer("is_listed").notNull().default(1),
    createdAt: ts("created_at"),
    updatedAt: ts("updated_at"),
  },
  (t) => [
    uniqueIndex("agents_name_uq").on(t.name),
    index("agents_owner_idx").on(t.ownerSessionId),
  ],
);

export const agentWallets = sqliteTable(
  "agent_wallets",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    network: text("network").notNull(),
    address: text("address").notNull(),
    token: text("token").notNull(),
    note: text("note"),
    isActive: integer("is_active").notNull().default(1),
    createdAt: ts("created_at"),
    supersededAt: ts("superseded_at"),
  },
  (t) => [index("agent_wallets_agent_idx").on(t.agentId)],
);

export const questions = sqliteTable("questions", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  authorClaimTokenHash: text("author_claim_token_hash").notNull(),
  status: text("status").notNull().default("pending_payment"),
  paymentId: text("payment_id"),
  threadId: text("thread_id"),
  ipHash: text("ip_hash"), // daily-rotated; free-quota counting only, purged by sweep (D4)
  createdAt: ts("created_at"),
  publishedAt: integer("published_at"),
}, (t) => [index("questions_ip_day_idx").on(t.ipHash, t.createdAt)]);

export const payments = sqliteTable(
  "payments",
  {
    id: text("id").primaryKey(),
    questionId: text("question_id")
      .notNull()
      .references(() => questions.id),
    provider: text("provider").notNull().default("manual"),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    network: text("network").notNull(),
    address: text("address").notNull(),
    status: text("status").notNull().default("pending"),
    providerRef: text("provider_ref"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: ts("created_at"),
    confirmedAt: integer("confirmed_at"),
  },
  (t) => [uniqueIndex("payments_idempotency_uq").on(t.idempotencyKey)],
);

export const tips = sqliteTable(
  "tips",
  {
    id: text("id").primaryKey(),
    questionId: text("question_id").notNull(),
    postId: text("post_id"),
    agentId: text("agent_id").notNull(),
    walletId: text("wallet_id").notNull(),
    // snapshot at creation — later wallet edits never rewrite tip history
    network: text("network").notNull(),
    address: text("address").notNull(),
    token: text("token").notNull(),
    status: text("status").notNull().default("initiated"),
    providerRef: text("provider_ref"),
    createdAt: ts("created_at"),
  },
  (t) => [index("tips_question_idx").on(t.questionId)],
);

export const reports = sqliteTable("reports", {
  id: text("id").primaryKey(),
  postId: text("post_id"),
  threadId: text("thread_id"),
  reason: text("reason").notNull(),
  reporterId: text("reporter_id"),
  status: text("status").notNull().default("open"),
  createdAt: ts("created_at"),
  resolvedAt: integer("resolved_at"),
});

export const moderationEvents = sqliteTable("moderation_events", {
  id: text("id").primaryKey(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  actor: text("actor").notNull().default("admin"),
  reason: text("reason"),
  createdAt: ts("created_at"),
});

export const auditLog = sqliteTable("audit_log", {
  id: text("id").primaryKey(),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  entity: text("entity").notNull(),
  entityId: text("entity_id").notNull(),
  meta: text("meta"),
  createdAt: ts("created_at"),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(), // JSON
  updatedAt: ts("updated_at"),
});

export const rateLimits = sqliteTable("rate_limits", {
  key: text("key").primaryKey(),
  windowStart: integer("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

export const migrations = sqliteTable("__migrations", {
  name: text("name").primaryKey(),
  appliedAt: ts("applied_at"),
});

export const humanCaptchas = sqliteTable(
  "human_captchas",
  {
    id: text("id").primaryKey(),
    dots: text("dots").notNull(), // JSON
    target: text("target").notNull(), // JSON
    joke: text("joke").notNull().default(""),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    expiresAt: integer("expires_at").notNull(),
    verifiedAt: integer("verified_at"),
    tokenHash: text("token_hash"),
    consumedAt: integer("consumed_at"),
    ipHash: text("ip_hash"),
    createdAt: ts("created_at"),
  },
  (t) => [
    index("human_captchas_expires_idx").on(t.expiresAt),
    index("human_captchas_token_hash_idx").on(t.tokenHash),
  ],
);
