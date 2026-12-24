// SPDX-License-Identifier: AGPL-3.0-or-later

import { APIErrorCodes } from '../core/Constants';
import { ForbiddenError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';

const RELATIONSHIP_FRIEND = 1;
const RELATIONSHIP_BLOCKED = 2;

function relationshipType(db: AppDatabase, userId: string, targetId: string): number | null {
  const row = db.sqlite
    .query('SELECT type FROM relationships WHERE user_id = ? AND target_user_id = ?')
    .get(userId, targetId) as { type: number } | null;
  return row?.type ?? null;
}

/** Whether either of the two users blocked the other. */
export function isBlockedBetween(db: AppDatabase, a: string, b: string): boolean {
  return relationshipType(db, a, b) === RELATIONSHIP_BLOCKED || relationshipType(db, b, a) === RELATIONSHIP_BLOCKED;
}

/** Communities whose members the user does not want direct messages from. */
function restrictedGuilds(db: AppDatabase, userId: string): string[] {
  const row = db.sqlite.query('SELECT settings_json FROM user_settings WHERE user_id = ?').get(userId) as {
    settings_json: string;
  } | null;
  try {
    const value = row ? (JSON.parse(row.settings_json) as { restricted_guilds?: unknown }).restricted_guilds : null;
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Throws unless `senderId` may write to `recipientId` directly. Blocks always win and friends always pass.
 * Unlike upstream, strangers on the same instance may write to each other unless the recipient restricted
 * direct messages from every community they share.
 */
export function assertCanDirectMessage(db: AppDatabase, senderId: string, recipientId: string): void {
  const denied = () =>
    new ForbiddenError({
      code: APIErrorCodes.CANNOT_SEND_MESSAGES_TO_USER,
      message: 'Cannot send messages to this user',
    });
  if (isBlockedBetween(db, senderId, recipientId)) throw denied();
  const bots = db.sqlite.query('SELECT 1 FROM users WHERE id IN (?, ?) AND is_bot = 1 LIMIT 1').get(senderId, recipientId);
  if (bots) {
    // Bots only reach people who share a community with them.
    const shared = db.sqlite
      .query(
        'SELECT 1 FROM guild_members a JOIN guild_members b ON b.guild_id = a.guild_id WHERE a.user_id = ? AND b.user_id = ? LIMIT 1',
      )
      .get(senderId, recipientId);
    if (!shared) throw denied();
  }
  if (relationshipType(db, senderId, recipientId) === RELATIONSHIP_FRIEND) return;

  const restricted = restrictedGuilds(db, recipientId);
  if (restricted.length === 0) return;
  const open = db.sqlite
    .query(
      `SELECT 1 FROM guild_members a JOIN guild_members b ON b.guild_id = a.guild_id
       WHERE a.user_id = ? AND b.user_id = ? AND a.guild_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
    )
    .get(senderId, recipientId, JSON.stringify(restricted));
  if (!open) throw denied();
}
