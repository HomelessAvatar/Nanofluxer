// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AuthService, UserPartialResponse, UserRecord } from '../auth/AuthService';
import type { AppConfig } from '../config/Config';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ForbiddenError, NotFoundError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { EventBus } from '../runtime/EventBus';

export const RelationshipTypes = {
  FRIEND: 1,
  BLOCKED: 2,
  INCOMING_REQUEST: 3,
  OUTGOING_REQUEST: 4,
} as const;

export interface RelationshipResponse {
  id: string;
  type: number;
  user: UserPartialResponse;
  since?: string;
  nickname: string | null;
  share_voice_activity: boolean;
  friend_shares_voice_activity: boolean;
}

export interface SavedMessageResponse {
  channel_id: string;
  message_id: string;
  saved_at: string;
  message?: Record<string, unknown>;
}

export interface SocialServiceDeps {
  db: AppDatabase;
  config: AppConfig;
  authService: AuthService;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
}

/** Manages friends/blocking relationships, pinned DMs, saved messages, mentions, and account helpers. */
export class SocialService {
  private readonly db: AppDatabase;
  private readonly authService: AuthService;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly bus?: EventBus;
  private readonly harvests = new Map<string, { id: string; user_id: string; status: string; created_at: string }>();
  private readonly latestHarvestByUser = new Map<string, string>();

  constructor(deps: SocialServiceDeps) {
    this.db = deps.db;
    this.authService = deps.authService;
    this.snowflakes = deps.snowflakes;
    this.bus = deps.bus;
  }

  private getPartialUser(userId: string): UserPartialResponse | null {
    const user = this.authService.getUserById(userId);
    if (!user || user.disabled) return null;
    return this.authService.toPartialUser(user);
  }

  private toRelationshipResponse(
    row: {
      target_user_id: string;
      type: number;
      nickname: string | null;
      share_voice_activity: number;
      since: string;
    },
    targetUser: UserPartialResponse,
    friendSharesVoiceActivity = true,
  ): RelationshipResponse {
    return {
      id: row.target_user_id,
      type: row.type,
      user: targetUser,
      since: row.since,
      nickname: row.nickname,
      share_voice_activity: Boolean(row.share_voice_activity),
      friend_shares_voice_activity: row.type === RelationshipTypes.FRIEND ? friendSharesVoiceActivity : true,
    };
  }

  listRelationships(userId: string): RelationshipResponse[] {
    const rows = this.db.sqlite
      .query(
        `SELECT r.target_user_id, r.type, r.nickname, r.share_voice_activity, r.since,
                COALESCE(rev.share_voice_activity, 0) AS friend_shares_voice
         FROM relationships r
         LEFT JOIN relationships rev
           ON rev.user_id = r.target_user_id AND rev.target_user_id = r.user_id
         WHERE r.user_id = ?
         ORDER BY r.since DESC`,
      )
      .all(userId) as Array<{
      target_user_id: string;
      type: number;
      nickname: string | null;
      share_voice_activity: number;
      since: string;
      friend_shares_voice: number;
    }>;

    const result: RelationshipResponse[] = [];
    for (const row of rows) {
      const targetUser = this.getPartialUser(row.target_user_id);
      if (!targetUser) continue;
      result.push(this.toRelationshipResponse(row, targetUser, Boolean(row.friend_shares_voice)));
    }
    return result;
  }

  sendFriendRequestByTag(userId: string, username: string, discriminator?: string): RelationshipResponse {
    let target: UserRecord | null = null;
    if (discriminator) {
      target =
        (this.db.sqlite
          .query('SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = ? AND disabled = 0')
          .get(username.trim(), discriminator.trim()) as UserRecord | null) ?? null;
    } else {
      target =
        (this.db.sqlite
          .query('SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND disabled = 0')
          .get(username.trim()) as UserRecord | null) ?? null;
    }

    if (!target) {
      throw new NotFoundError({ message: 'User not found' });
    }
    return this.upsertRelationship(userId, target.id);
  }

  upsertRelationship(userId: string, targetUserId: string, requestedType?: number): RelationshipResponse {
    if (userId === targetUserId) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Cannot create a relationship with yourself',
      });
    }

    const target = this.authService.getUserById(targetUserId);
    if (!target || target.disabled) {
      throw new NotFoundError({ message: 'User not found' });
    }

    const nowIso = new Date().toISOString();
    const targetPartial = this.authService.toPartialUser(target);
    const selfPartial = this.authService.toPartialUser(this.authService.getUserById(userId)!);

    if (requestedType === RelationshipTypes.BLOCKED) {
      const result = this.db.writeTransaction(() => {
        const rev = this.db.sqlite
          .query('SELECT type FROM relationships WHERE user_id = ? AND target_user_id = ?')
          .get(targetUserId, userId) as { type: number } | null;

        if (rev && rev.type !== RelationshipTypes.BLOCKED) {
          this.db.sqlite
            .query('DELETE FROM relationships WHERE user_id = ? AND target_user_id = ?')
            .run(targetUserId, userId);
        }

        this.db.sqlite
          .query(
            `INSERT INTO relationships (user_id, target_user_id, type, nickname, share_voice_activity, since, updated_at)
             VALUES (?, ?, ?, NULL, 0, ?, ?)
             ON CONFLICT(user_id, target_user_id) DO UPDATE SET
               type = excluded.type,
               updated_at = excluded.updated_at`,
          )
          .run(userId, targetUserId, RelationshipTypes.BLOCKED, nowIso, nowIso);

        return { revRemoved: Boolean(rev && rev.type !== RelationshipTypes.BLOCKED) };
      });

      const response = this.toRelationshipResponse(
        {
          target_user_id: targetUserId,
          type: RelationshipTypes.BLOCKED,
          nickname: null,
          share_voice_activity: 0,
          since: nowIso,
        },
        targetPartial,
      );
      this.bus?.emit('RELATIONSHIP_ADD', { user_id: userId, relationship: response as unknown as Record<string, unknown> });
      if (result.revRemoved) {
        this.bus?.emit('RELATIONSHIP_REMOVE', { user_id: targetUserId, id: userId, type: RelationshipTypes.FRIEND });
      }
      return response;
    }

    const txResult = this.db.writeTransaction(() => {
      const existing = this.db.sqlite
        .query('SELECT type, since, nickname, share_voice_activity FROM relationships WHERE user_id = ? AND target_user_id = ?')
        .get(userId, targetUserId) as {
        type: number;
        since: string;
        nickname: string | null;
        share_voice_activity: number;
      } | null;

      if (existing?.type === RelationshipTypes.FRIEND) {
        return { mode: 'already_friend' as const, existing };
      }

      const reverse = this.db.sqlite
        .query('SELECT type FROM relationships WHERE user_id = ? AND target_user_id = ?')
        .get(targetUserId, userId) as { type: number } | null;

      if (reverse?.type === RelationshipTypes.BLOCKED) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Cannot send friend request to this user',
        });
      }

      const isAccepting =
        existing?.type === RelationshipTypes.INCOMING_REQUEST ||
        reverse?.type === RelationshipTypes.OUTGOING_REQUEST;

      if (isAccepting) {
        this.db.sqlite
          .query(
            `INSERT INTO relationships (user_id, target_user_id, type, nickname, share_voice_activity, since, updated_at)
             VALUES (?, ?, ?, NULL, 0, ?, ?)
             ON CONFLICT(user_id, target_user_id) DO UPDATE SET
               type = excluded.type,
               since = excluded.since,
               updated_at = excluded.updated_at`,
          )
          .run(userId, targetUserId, RelationshipTypes.FRIEND, nowIso, nowIso);

        this.db.sqlite
          .query(
            `INSERT INTO relationships (user_id, target_user_id, type, nickname, share_voice_activity, since, updated_at)
             VALUES (?, ?, ?, NULL, 0, ?, ?)
             ON CONFLICT(user_id, target_user_id) DO UPDATE SET
               type = excluded.type,
               since = excluded.since,
               updated_at = excluded.updated_at`,
          )
          .run(targetUserId, userId, RelationshipTypes.FRIEND, nowIso, nowIso);

        return { mode: 'accepted' as const };
      }

      this.db.sqlite
        .query(
          `INSERT INTO relationships (user_id, target_user_id, type, nickname, share_voice_activity, since, updated_at)
           VALUES (?, ?, ?, NULL, 0, ?, ?)
           ON CONFLICT(user_id, target_user_id) DO UPDATE SET
             type = excluded.type,
             updated_at = excluded.updated_at`,
        )
        .run(userId, targetUserId, RelationshipTypes.OUTGOING_REQUEST, nowIso, nowIso);

      this.db.sqlite
        .query(
          `INSERT INTO relationships (user_id, target_user_id, type, nickname, share_voice_activity, since, updated_at)
           VALUES (?, ?, ?, NULL, 0, ?, ?)
           ON CONFLICT(user_id, target_user_id) DO UPDATE SET
             type = excluded.type,
             updated_at = excluded.updated_at`,
        )
        .run(targetUserId, userId, RelationshipTypes.INCOMING_REQUEST, nowIso, nowIso);

      return { mode: 'pending' as const };
    });

    if (txResult.mode === 'already_friend') {
      return this.toRelationshipResponse(
        {
          target_user_id: targetUserId,
          type: txResult.existing.type,
          nickname: txResult.existing.nickname,
          share_voice_activity: txResult.existing.share_voice_activity,
          since: txResult.existing.since,
        },
        targetPartial,
      );
    }

    if (txResult.mode === 'accepted') {
      const selfRel = this.toRelationshipResponse(
        {
          target_user_id: targetUserId,
          type: RelationshipTypes.FRIEND,
          nickname: null,
          share_voice_activity: 0,
          since: nowIso,
        },
        targetPartial,
      );
      const targetRel = this.toRelationshipResponse(
        {
          target_user_id: userId,
          type: RelationshipTypes.FRIEND,
          nickname: null,
          share_voice_activity: 0,
          since: nowIso,
        },
        selfPartial,
      );
      this.bus?.emit('RELATIONSHIP_UPDATE', { user_id: userId, relationship: selfRel as unknown as Record<string, unknown> });
      this.bus?.emit('RELATIONSHIP_UPDATE', { user_id: targetUserId, relationship: targetRel as unknown as Record<string, unknown> });
      return selfRel;
    }

    const outgoingRel = this.toRelationshipResponse(
      {
        target_user_id: targetUserId,
        type: RelationshipTypes.OUTGOING_REQUEST,
        nickname: null,
        share_voice_activity: 0,
        since: nowIso,
      },
      targetPartial,
    );
    const incomingRel = this.toRelationshipResponse(
      {
        target_user_id: userId,
        type: RelationshipTypes.INCOMING_REQUEST,
        nickname: null,
        share_voice_activity: 0,
        since: nowIso,
      },
      selfPartial,
    );
    this.bus?.emit('RELATIONSHIP_ADD', { user_id: userId, relationship: outgoingRel as unknown as Record<string, unknown> });
    this.bus?.emit('RELATIONSHIP_ADD', { user_id: targetUserId, relationship: incomingRel as unknown as Record<string, unknown> });
    return outgoingRel;
  }

  updateRelationshipNickname(userId: string, targetUserId: string, nickname: string | null): RelationshipResponse {
    const target = this.getPartialUser(targetUserId);
    if (!target) {
      throw new NotFoundError({ message: 'User not found' });
    }
    const nowIso = new Date().toISOString();

    const row = this.db.writeTransaction(() => {
      const existing = this.db.sqlite
        .query('SELECT target_user_id, type, nickname, share_voice_activity, since FROM relationships WHERE user_id = ? AND target_user_id = ?')
        .get(userId, targetUserId) as {
        target_user_id: string;
        type: number;
        nickname: string | null;
        share_voice_activity: number;
        since: string;
      } | null;

      if (!existing) {
        throw new NotFoundError({ message: 'Relationship not found' });
      }

      const normalized = nickname?.trim() ? nickname.trim() : null;
      this.db.sqlite
        .query('UPDATE relationships SET nickname = ?, updated_at = ? WHERE user_id = ? AND target_user_id = ?')
        .run(normalized, nowIso, userId, targetUserId);

      return { ...existing, nickname: normalized };
    });

    const response = this.toRelationshipResponse(row, target);
    this.bus?.emit('RELATIONSHIP_UPDATE', { user_id: userId, relationship: response as unknown as Record<string, unknown> });
    return response;
  }

  removeRelationship(userId: string, targetUserId: string): void {
    const result = this.db.writeTransaction(() => {
      const existing = this.db.sqlite
        .query('SELECT type FROM relationships WHERE user_id = ? AND target_user_id = ?')
        .get(userId, targetUserId) as { type: number } | null;

      if (!existing) {
        return null;
      }

      this.db.sqlite
        .query('DELETE FROM relationships WHERE user_id = ? AND target_user_id = ?')
        .run(userId, targetUserId);

      let removedReverse = false;
      if (existing.type !== RelationshipTypes.BLOCKED) {
        const rev = this.db.sqlite
          .query('SELECT type FROM relationships WHERE user_id = ? AND target_user_id = ?')
          .get(targetUserId, userId) as { type: number } | null;
        if (rev && rev.type !== RelationshipTypes.BLOCKED) {
          this.db.sqlite
            .query('DELETE FROM relationships WHERE user_id = ? AND target_user_id = ?')
            .run(targetUserId, userId);
          removedReverse = true;
        }
      }

      return { type: existing.type, removedReverse };
    });

    if (!result) {
      return;
    }

    this.bus?.emit('RELATIONSHIP_REMOVE', { user_id: userId, id: targetUserId, type: result.type });
    if (result.removedReverse) {
      this.bus?.emit('RELATIONSHIP_REMOVE', { user_id: targetUserId, id: userId, type: result.type });
    }
  }

  listPinnedDms(userId: string): string[] {
    const rows = this.db.sqlite
      .query('SELECT channel_id FROM pinned_dms WHERE user_id = ? ORDER BY pinned_at DESC')
      .all(userId) as Array<{ channel_id: string }>;
    return rows.map((r) => r.channel_id);
  }

  bulkIgnoreFriendRequests(
    userId: string,
    options: { filter?: 'all' | 'new_accounts'; maxAccountAgeSeconds?: number } = {},
  ): { ignored_count: number } {
    const incomingRows = this.db.sqlite
      .query(
        `SELECT r.target_user_id, u.created_at
         FROM relationships r
         JOIN users u ON u.id = r.target_user_id
         WHERE r.user_id = ? AND r.type = ?`,
      )
      .all(userId, RelationshipTypes.INCOMING_REQUEST) as Array<{ target_user_id: string; created_at: string }>;

    const maxAgeMs =
      options.filter === 'new_accounts' ? Math.max(0, options.maxAccountAgeSeconds ?? 7 * 24 * 3600) * 1000 : null;
    const nowMs = Date.now();
    const removedIds: string[] = [];

    this.db.writeTransaction(() => {
      for (const row of incomingRows) {
        if (maxAgeMs !== null) {
          const createdMs = Date.parse(row.created_at);
          if (Number.isFinite(createdMs) && nowMs - createdMs > maxAgeMs) {
            continue;
          }
        }
        this.db.sqlite
          .query('DELETE FROM relationships WHERE user_id = ? AND target_user_id = ?')
          .run(userId, row.target_user_id);
        this.db.sqlite
          .query('DELETE FROM relationships WHERE user_id = ? AND target_user_id = ? AND type = ?')
          .run(row.target_user_id, userId, RelationshipTypes.OUTGOING_REQUEST);
        removedIds.push(row.target_user_id);
      }
    });

    for (const targetId of removedIds) {
      this.bus?.emit('RELATIONSHIP_REMOVE', { user_id: userId, id: targetId, type: RelationshipTypes.INCOMING_REQUEST });
      this.bus?.emit('RELATIONSHIP_REMOVE', { user_id: targetId, id: userId, type: RelationshipTypes.OUTGOING_REQUEST });
    }

    return { ignored_count: removedIds.length };
  }

  pinDmChannel(userId: string, channelId: string): void {
    const ch = this.db.sqlite
      .query('SELECT id FROM channels WHERE id = ? AND guild_id IS NULL')
      .get(channelId) as { id: string } | null;
    if (!ch) {
      throw new NotFoundError({ message: 'DM channel not found' });
    }
    this.db.sqlite
      .query(
        `INSERT INTO pinned_dms (user_id, channel_id, pinned_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(user_id, channel_id) DO NOTHING`,
      )
      .run(userId, channelId);
    this.bus?.emit('USER_PINNED_DMS_UPDATE', {
      user_id: userId,
      pinned_dm_channel_ids: this.listPinnedDms(userId),
    });
  }

  unpinDmChannel(userId: string, channelId: string): void {
    this.db.sqlite
      .query('DELETE FROM pinned_dms WHERE user_id = ? AND channel_id = ?')
      .run(userId, channelId);
    this.bus?.emit('USER_PINNED_DMS_UPDATE', {
      user_id: userId,
      pinned_dm_channel_ids: this.listPinnedDms(userId),
    });
  }

  listSavedMessages(userId: string): SavedMessageResponse[] {
    const rows = this.db.sqlite
      .query(
        `SELECT sm.channel_id, sm.message_id, sm.saved_at, m.content, m.author_id, m.created_at
         FROM saved_messages sm
         LEFT JOIN messages m ON m.id = sm.message_id
         WHERE sm.user_id = ?
         ORDER BY sm.saved_at DESC`,
      )
      .all(userId) as Array<{
      channel_id: string;
      message_id: string;
      saved_at: string;
      content: string | null;
      author_id: string | null;
      created_at: string | null;
    }>;

    return rows.map((row) => ({
      channel_id: row.channel_id,
      message_id: row.message_id,
      saved_at: row.saved_at,
      ...(row.content !== null
        ? {
            message: {
              id: row.message_id,
              channel_id: row.channel_id,
              content: row.content,
              author: row.author_id ? this.getPartialUser(row.author_id) : null,
              timestamp: row.created_at,
            },
          }
        : {}),
    }));
  }

  saveMessage(userId: string, channelId: string, messageId: string): SavedMessageResponse {
    const msg = this.db.sqlite
      .query('SELECT id, channel_id FROM messages WHERE id = ? AND channel_id = ?')
      .get(messageId, channelId) as { id: string; channel_id: string } | null;
    if (!msg) {
      throw new NotFoundError({ message: 'Message not found' });
    }
    const nowIso = new Date().toISOString();
    this.db.sqlite
      .query(
        `INSERT INTO saved_messages (user_id, message_id, channel_id, saved_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, message_id) DO NOTHING`,
      )
      .run(userId, messageId, channelId, nowIso);
    const saved = { channel_id: channelId, message_id: messageId, saved_at: nowIso };
    this.bus?.emit('SAVED_MESSAGE_CREATE', { user_id: userId, ...saved });
    return saved;
  }

  unsaveMessage(userId: string, messageId: string): void {
    this.db.sqlite
      .query('DELETE FROM saved_messages WHERE user_id = ? AND message_id = ?')
      .run(userId, messageId);
    this.bus?.emit('SAVED_MESSAGE_DELETE', { user_id: userId, message_id: messageId });
  }

  listMentions(userId: string, limit = 25): Array<Record<string, unknown>> {
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const rows = this.db.sqlite
      .query(
        `SELECT m.id, m.channel_id, m.author_id, m.content, m.created_at
         FROM messages m
         WHERE m.content LIKE ?
         ORDER BY m.id DESC
         LIMIT ?`,
      )
      .all(`%<@${userId}>%`, safeLimit) as Array<{
      id: string;
      channel_id: string;
      author_id: string;
      content: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      channel_id: row.channel_id,
      content: row.content,
      timestamp: row.created_at,
      author: this.getPartialUser(row.author_id),
    }));
  }

  checkUsernameAvailability(username: string): boolean {
    const cleaned = username.trim();
    if (!cleaned) return false;
    const row = this.db.sqlite
      .query('SELECT id FROM users WHERE LOWER(username) = LOWER(?)')
      .get(cleaned) as { id: string } | null;
    return !row;
  }

  checkTagAvailability(username: string, discriminator: string): boolean {
    const row = this.db.sqlite
      .query('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND discriminator = ?')
      .get(username.trim(), discriminator.trim()) as { id: string } | null;
    return Boolean(row);
  }

  suggestUsernames(seed?: string): string[] {
    const base = (seed ?? 'user').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 'user';
    const suggestions: string[] = [];
    for (let i = 0; i < 6; i++) {
      const candidate = `${base}_${Math.floor(100 + Math.random() * 9000)}`;
      if (this.checkUsernameAvailability(candidate)) {
        suggestions.push(candidate);
      }
    }
    return suggestions;
  }

  bulkDeleteMyMessages(
    userId: string,
    scope: { channelId?: string; guildId?: string },
  ): { deleted_count: number } {
    return this.db.writeTransaction(() => {
      if (scope.channelId) {
        const res = this.db.sqlite
          .query('DELETE FROM messages WHERE author_id = ? AND channel_id = ?')
          .run(userId, scope.channelId);
        return { deleted_count: res.changes };
      }
      if (scope.guildId) {
        const res = this.db.sqlite
          .query(
            `DELETE FROM messages
             WHERE author_id = ?
               AND channel_id IN (SELECT id FROM channels WHERE guild_id = ?)`,
          )
          .run(userId, scope.guildId);
        return { deleted_count: res.changes };
      }
      const res = this.db.sqlite
        .query('DELETE FROM messages WHERE author_id = ?')
        .run(userId);
      return { deleted_count: res.changes };
    });
  }

  disableOrDeleteAccount(userId: string, action: 'disable' | 'delete'): void {
    const nowIso = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(nowIso, userId);

      if (action === 'disable') {
        this.db.sqlite
          .query('UPDATE users SET disabled = 1, updated_at = ? WHERE id = ?')
          .run(nowIso, userId);
      } else {
        this.db.sqlite
          .query(
            `UPDATE users
             SET disabled = 1,
                 email = NULL,
                 password_hash = NULL,
                 username = ?,
                 global_name = NULL,
                 bio = NULL,
                 avatar_hash = NULL,
                 banner_hash = NULL,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(`deleted_${userId.slice(-8)}`, nowIso, userId);
      }
    });
    this.bus?.emit('USER_DISABLED', { id: userId });
  }

  getLatestHarvest(userId: string): { id: string; status: string; created_at: string } | null {
    const latestId = this.latestHarvestByUser.get(userId);
    if (!latestId) return null;
    const entry = this.harvests.get(latestId);
    if (!entry) return null;
    return { id: entry.id, status: entry.status, created_at: entry.created_at };
  }

  createHarvest(userId: string): { id: string; status: string; created_at: string } {
    const id = this.snowflakes.generateString();
    const createdAt = new Date().toISOString();
    this.harvests.set(id, { id, user_id: userId, status: 'completed', created_at: createdAt });
    this.latestHarvestByUser.set(userId, id);
    return { id, status: 'completed', created_at: createdAt };
  }

  getHarvestStatus(userId: string, harvestId: string): Record<string, unknown> {
    const entry = this.harvests.get(harvestId);
    if (!entry) {
      throw new NotFoundError({ message: 'Data harvest not found' });
    }
    if (entry.user_id !== userId) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Cannot access another user data harvest',
      });
    }
    const expiresAt = new Date(Date.parse(entry.created_at) + 7 * 24 * 60 * 60 * 1000).toISOString();
    return {
      harvest_id: entry.id,
      status: entry.status,
      created_at: entry.created_at,
      started_at: entry.created_at,
      completed_at: entry.created_at,
      failed_at: null,
      file_size: null,
      progress_percent: 100,
      progress_step: null,
      error_message: null,
      download_url_expires_at: expiresAt,
      expires_at: expiresAt,
    };
  }

  downloadHarvest(userId: string, harvestId: string): Record<string, unknown> {
    const entry = this.harvests.get(harvestId);
    if (!entry) {
      throw new NotFoundError({ message: 'Data harvest not found' });
    }
    if (entry.user_id !== userId) {
      throw new ForbiddenError({
        code: APIErrorCodes.ACCESS_DENIED,
        message: 'Cannot download another user data harvest',
      });
    }

    const userRecord = this.authService.getUserById(userId);
    const user = userRecord ? this.authService.toPrivateUser(userRecord) : null;
    const guilds = this.db.sqlite
      .query(
        `SELECT g.id, g.name, g.owner_id, gm.joined_at, gm.nick
         FROM guild_members gm
         JOIN guilds g ON g.id = gm.guild_id
         WHERE gm.user_id = ?`,
      )
      .all(userId);
    const relationships = this.listRelationships(userId);
    const messages = this.db.sqlite
      .query(
        `SELECT id, channel_id, content, created_at, edited_timestamp
         FROM messages
         WHERE author_id = ?
         ORDER BY id DESC
         LIMIT 1000`,
      )
      .all(userId);

    return {
      harvest_id: entry.id,
      exported_at: new Date().toISOString(),
      user,
      guilds,
      relationships,
      messages,
    };
  }
}
