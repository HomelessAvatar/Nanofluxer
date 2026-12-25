-- SPDX-License-Identifier: AGPL-3.0-or-later

-- Mentions a user removed from their recent mentions or marked as read there.
CREATE TABLE hidden_mentions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, message_id)
) WITHOUT ROWID;
CREATE INDEX idx_hidden_mentions_message ON hidden_mentions(message_id);

-- Picture a webhook message uses instead of the picture of its webhook.
ALTER TABLE messages ADD COLUMN webhook_avatar_hash TEXT;

-- Forum and media posts opened by a webhook. owner_id only accepts users.
ALTER TABLE channels ADD COLUMN webhook_owner_id TEXT;
