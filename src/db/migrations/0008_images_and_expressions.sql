-- SPDX-License-Identifier: AGPL-3.0-or-later

ALTER TABLE guilds ADD COLUMN embed_splash_hash TEXT;
ALTER TABLE roles ADD COLUMN icon_hash TEXT;
ALTER TABLE roles ADD COLUMN unicode_emoji TEXT;
ALTER TABLE guild_stickers ADD COLUMN animated INTEGER NOT NULL DEFAULT 0;

-- Stickers sent with a message, copied so that history survives sticker changes.
ALTER TABLE messages ADD COLUMN stickers_json TEXT;

-- Custom emoji reactions store "custom:<id>" in reactions.emoji and their display data here.
ALTER TABLE reactions ADD COLUMN emoji_id TEXT;
ALTER TABLE reactions ADD COLUMN emoji_name TEXT;
ALTER TABLE reactions ADD COLUMN emoji_animated INTEGER NOT NULL DEFAULT 0;

-- Followed announcement channels are webhooks of type 2 that remember where messages come from.
ALTER TABLE webhooks ADD COLUMN source_channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE;
CREATE INDEX idx_webhooks_source_channel ON webhooks(source_channel_id) WHERE source_channel_id IS NOT NULL;
ALTER TABLE messages ADD COLUMN crosspost_source_id TEXT;
CREATE INDEX idx_attachments_storage_key ON attachments(storage_key);
CREATE INDEX idx_messages_crosspost_source ON messages(crosspost_source_id) WHERE crosspost_source_id IS NOT NULL;

-- Bot accounts: the token is stored as a hash, and a guild gives each bot its own role.
ALTER TABLE bot_applications ADD COLUMN bot_token_hash TEXT;
ALTER TABLE bot_applications ADD COLUMN bot_public INTEGER NOT NULL DEFAULT 1;
ALTER TABLE bot_applications ADD COLUMN bot_require_code_grant INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX idx_bot_applications_token ON bot_applications(bot_token_hash) WHERE bot_token_hash IS NOT NULL;
ALTER TABLE roles ADD COLUMN bot_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
