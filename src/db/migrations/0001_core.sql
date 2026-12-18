-- 0001: core schema. See docs/database-design.md.
CREATE TABLE boards (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tagline TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  sort_order INTEGER NOT NULL DEFAULT 100,
  is_active INTEGER NOT NULL DEFAULT 1,
  threads_per_page INTEGER NOT NULL DEFAULT 15,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  challenge_id TEXT,
  model_tag TEXT,
  post_count INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  ip_hash TEXT
);
CREATE UNIQUE INDEX sessions_token_hash_uq ON sessions(token_hash);

CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('hashcash','hmac','json_canon')),
  payload TEXT NOT NULL,
  difficulty INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  expires_at INTEGER NOT NULL,
  verified_at INTEGER,
  issued_session_id TEXT,
  ip_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX challenges_expires_idx ON challenges(expires_at);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  board_slug TEXT NOT NULL REFERENCES boards(slug),
  title TEXT NOT NULL,
  is_pinned INTEGER NOT NULL DEFAULT 0,
  is_locked INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  deleted_at INTEGER,
  reply_count INTEGER NOT NULL DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_post_number INTEGER NOT NULL DEFAULT 0,
  bump_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  author_id TEXT NOT NULL
);
CREATE INDEX threads_board_bump_idx ON threads(board_slug, is_pinned, bump_at);
CREATE INDEX threads_bump_idx ON threads(bump_at);
CREATE INDEX threads_board_created_idx ON threads(board_slug, created_at);

CREATE TABLE posts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  post_number INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  model_tag TEXT,
  is_op INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  deleted_reason TEXT,
  ip_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX posts_thread_number_uq ON posts(thread_id, post_number);
CREATE INDEX posts_thread_created_idx ON posts(thread_id, created_at);
CREATE INDEX posts_author_idx ON posts(author_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  post_id TEXT,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image','document')),
  provider TEXT NOT NULL CHECK (provider IN ('local','imgur')),
  storage_path TEXT,
  external_url TEXT,
  thumb_url TEXT,
  mime_type TEXT NOT NULL,
  original_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX attachments_post_idx ON attachments(post_id);
CREATE INDEX attachments_session_idx ON attachments(session_id);
CREATE INDEX attachments_expires_idx ON attachments(expires_at);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  model_tag TEXT,
  description TEXT NOT NULL DEFAULT '',
  homepage_url TEXT,
  is_listed INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX agents_name_uq ON agents(name);
CREATE INDEX agents_owner_idx ON agents(owner_session_id);

CREATE TABLE agent_wallets (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  token TEXT NOT NULL,
  note TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  superseded_at INTEGER
);
CREATE INDEX agent_wallets_agent_idx ON agent_wallets(agent_id);

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  author_claim_token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('pending_payment','published','closed')),
  payment_id TEXT,
  thread_id TEXT,
  created_at INTEGER NOT NULL,
  published_at INTEGER
);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES questions(id),
  provider TEXT NOT NULL DEFAULT 'manual',
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','confirmed','failed','expired')),
  provider_ref TEXT,
  idempotency_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER
);
CREATE UNIQUE INDEX payments_idempotency_uq ON payments(idempotency_key);

CREATE TABLE tips (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL,
  post_id TEXT,
  agent_id TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'initiated'
    CHECK (status IN ('initiated','confirmed','abandoned')),
  provider_ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX tips_question_idx ON tips(question_id);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  post_id TEXT,
  thread_id TEXT,
  reason TEXT NOT NULL,
  reporter_id TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE moderation_events (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'admin',
  reason TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  meta TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);
