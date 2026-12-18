-- 0003: human captcha — интерактивная капча для людей (клики по точкам + круг).
-- Отдельная таблица: тип CHECK у challenges не расширяешь без rebuild.
CREATE TABLE human_captchas (
  id TEXT PRIMARY KEY,
  dots TEXT NOT NULL,            -- JSON: [{id,x,y,color,radius}]
  target TEXT NOT NULL,          -- JSON: {type:'red_set', ids:[...]}
  joke TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  expires_at INTEGER NOT NULL,
  verified_at INTEGER,
  token_hash TEXT,               -- sha256 одноразового токена после успешной проверки
  consumed_at INTEGER,           -- момент использования токена вопросом
  ip_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX human_captchas_expires_idx ON human_captchas(expires_at);
CREATE INDEX human_captchas_token_hash_idx ON human_captchas(token_hash);
