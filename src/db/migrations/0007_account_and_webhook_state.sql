-- SPDX-License-Identifier: AGPL-3.0-or-later

-- Webhook messages may override the webhook name per message.
ALTER TABLE messages ADD COLUMN webhook_username TEXT;

-- Connections were marked verified without any ownership proof before this version.
UPDATE user_connections SET verified = 0;

-- An account its owner disabled comes back at the next sign-in; one disabled by an admin does not.
ALTER TABLE users ADD COLUMN self_disabled INTEGER NOT NULL DEFAULT 0;
