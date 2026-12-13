-- SPDX-License-Identifier: AGPL-3.0-or-later

ALTER TABLE messages ADD COLUMN poll_json TEXT;

CREATE TABLE IF NOT EXISTS poll_votes (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  answer_id INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (message_id, answer_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_poll_votes_msg_answer ON poll_votes(message_id, answer_id);

CREATE TABLE IF NOT EXISTS user_favorites (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT,
  alt_text TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  proxy_url TEXT,
  content_type TEXT,
  content_hash TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration REAL,
  nsfw INTEGER NOT NULL DEFAULT 0,
  is_gifv INTEGER NOT NULL DEFAULT 0,
  send_as TEXT NOT NULL DEFAULT 'attachment',
  status TEXT NOT NULL DEFAULT 'ready',
  stored INTEGER NOT NULL DEFAULT 0,
  source_json TEXT NOT NULL DEFAULT '{}',
  message_json TEXT,
  origin_json TEXT,
  storage_key TEXT,
  favorited_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_favorites_user ON user_favorites(user_id, favorited_at DESC);

CREATE TABLE IF NOT EXISTS guild_self_assignable_roles (
  guild_id TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  sections_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_mobile_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  token TEXT NOT NULL,
  user_agent TEXT,
  app_id TEXT,
  provider_environment TEXT NOT NULL DEFAULT 'production',
  encryption_key TEXT,
  auth_secret TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, platform, token)
);

CREATE TABLE IF NOT EXISTS stage_instances (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  privacy_level INTEGER NOT NULL DEFAULT 2,
  discoverable_disabled INTEGER NOT NULL DEFAULT 0,
  guild_scheduled_event_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS user_guild_visits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  source_json TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  opened_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, guild_id)
);

CREATE TABLE IF NOT EXISTS oauth2_tokens (
  token_hash TEXT PRIMARY KEY,
  token_type TEXT NOT NULL,
  application_id TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS report_submissions (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  guild_id TEXT,
  channel_id TEXT,
  revision_hash TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE user_connections ADD COLUMN provider_id TEXT;
ALTER TABLE user_connections ADD COLUMN url TEXT;
ALTER TABLE bot_applications ADD COLUMN client_secret_hash TEXT;
ALTER TABLE bot_applications ADD COLUMN redirect_uris_json TEXT NOT NULL DEFAULT '[]';
