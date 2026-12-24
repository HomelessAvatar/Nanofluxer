// SPDX-License-Identifier: AGPL-3.0-or-later

import type { UserPartialResponse } from '../auth/AuthService';
import {
  APIErrorCodes,
  AuditLogActionType,
  FLUXER_EPOCH,
  PermissionBits,
} from '../core/Constants';
import {
  BadRequestError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  ValidationError,
} from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import type { AttachmentService } from '../media/AttachmentService';
import {
  assertPermission,
  computeBasePermissions,
  hasPermission,
  outranksMember,
} from '../permissions/Permissions';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';
import { AuditLogService, computeAuditLogChanges } from './AuditLogService';

const SECONDS_PER_DAY = 86_400;
const MAX_DELETE_MESSAGE_SECONDS = 604_800; // 7 days
const MAX_TIMEOUT_MS = 365 * 24 * 60 * 60 * 1000; // 365 days per upstream Fluxer

export interface ModerationServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  auditLogService?: AuditLogService;
  attachmentService?: AttachmentService;
  store?: EphemeralStore;
}

export interface BanMemberOptions {
  delete_message_seconds?: number;
  delete_message_days?: number;
  reason?: string | null;
  audit_log_reason?: string | null;
}

export interface UpdateMemberInput {
  nick?: string | null;
  roles?: string[];
  mute?: boolean;
  deaf?: boolean;
  /** Voice channel the member is being moved to, `null` to disconnect them. The caller performs the move. */
  channel_id?: string | null;
  communication_disabled_until?: string | null;
  timeout_reason?: string | null;
  /** Hashes of already stored pictures; only set for the member's own profile. */
  avatar_hash?: string | null;
  banner_hash?: string | null;
}

interface GuildRow {
  id: string;
  owner_id: string;
}

interface GuildMemberRow {
  guild_id: string;
  user_id: string;
  nick: string | null;
  avatar_hash: string | null;
  banner_hash: string | null;
  bio: string | null;
  joined_at: string;
  communication_disabled_until: string | null;
  deaf: number;
  mute: number;
  flags: number;
}

interface UserRow {
  id: string;
  username: string;
  discriminator: string;
  global_name: string | null;
  avatar_hash: string | null;
  flags: number;
  is_bot: number;
}

interface RoleRow {
  id: string;
  guild_id: string;
  name: string;
  position: number;
}

interface BanRow {
  guild_id: string;
  user_id: string;
  reason: string | null;
  banned_by: string | null;
  created_at: string;
}

function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value.includes('T') && (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value))) {
    return value;
  }
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  if (value.includes('T') && (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value))) {
    return Date.parse(value);
  }
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(normalized);
}

function snowflakeTimestampMs(id: string): number {
  try {
    return Number((BigInt(id) >> 22n) + BigInt(FLUXER_EPOCH));
  } catch {
    return Number.NaN;
  }
}

/** Removes all `thread_members` rows for `userId` in `guildId` and updates `channels.member_count`. */
export function cleanupGuildThreadMemberships(db: AppDatabase, guildId: string, userId: string): void {
  const affectedThreads = db.sqlite
    .query(
      `SELECT tm.thread_id
       FROM thread_members tm
       JOIN channels c ON c.id = tm.thread_id
       WHERE c.guild_id = ? AND tm.user_id = ?`,
    )
    .all(guildId, userId) as Array<{ thread_id: string }>;

  if (affectedThreads.length === 0) {
    return;
  }

  db.sqlite
    .query(
      `DELETE FROM thread_members
       WHERE user_id = ? AND thread_id IN (SELECT id FROM channels WHERE guild_id = ?)`,
    )
    .run(userId, guildId);

  for (const row of affectedThreads) {
    db.sqlite
      .query(
        'UPDATE channels SET member_count = (SELECT COUNT(*) FROM thread_members WHERE thread_id = ?) WHERE id = ?',
      )
      .run(row.thread_id, row.thread_id);
  }
}

/** Handles guild moderation actions (kick, ban/unban + message purge, timeouts, member updates) and records audit logs. */
export class ModerationService {
  private readonly db: AppDatabase;
  private readonly bus?: EventBus;
  private readonly auditLog: AuditLogService;
  private readonly attachmentService?: AttachmentService;
  private readonly store?: EphemeralStore;

  constructor(deps: ModerationServiceDeps) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.auditLog =
      deps.auditLogService ??
      new AuditLogService({
        db: deps.db,
        snowflakes: deps.snowflakes,
        bus: deps.bus,
      });
    this.attachmentService = deps.attachmentService;
    this.store = deps.store;
  }

  private getGuildOrThrow(guildId: string): GuildRow {
    const guild = this.db.sqlite.query('SELECT id, owner_id FROM guilds WHERE id = ?').get(guildId) as GuildRow | null;
    if (!guild) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    }
    return guild;
  }

  private assertGuildMember(guildId: string, userId: string): GuildRow {
    const guild = this.getGuildOrThrow(guildId);
    const member = this.db.sqlite
      .query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId);
    if (!member) {
      throw new MissingAccessError();
    }
    return guild;
  }

  private getUserOrThrow(userId: string): UserRow {
    const user = this.db.sqlite
      .query(
        'SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id = ?',
      )
      .get(userId) as UserRow | null;
    if (!user) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_USER, message: 'Unknown user' });
    }
    return user;
  }

  private toPartialUser(user: UserRow): UserPartialResponse {
    return {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      global_name: user.global_name,
      avatar: user.avatar_hash,
      avatar_color: null,
      ...(user.is_bot ? { bot: true } : {}),
      flags: user.flags,
    };
  }

  private getHighestRolePosition(guildId: string, userId: string): number {
    const row = this.db.sqlite
      .query(
        `SELECT MAX(r.position) AS max_pos
         FROM member_roles mr
         JOIN roles r ON r.id = mr.role_id AND r.guild_id = mr.guild_id
         WHERE mr.guild_id = ? AND mr.user_id = ?`,
      )
      .get(guildId, userId) as { max_pos: number | null } | null;
    return row?.max_pos ?? 0;
  }

  private assertCanActOnTarget(guild: GuildRow, actorId: string, targetUserId: string, actionName: string): void {
    if (targetUserId === guild.owner_id) {
      throw new MissingPermissionsError(`Cannot ${actionName} the guild owner`);
    }
    if (!outranksMember(this.db, guild.id, actorId, targetUserId)) {
      throw new MissingPermissionsError();
    }
  }

  private getMemberRoleIds(guildId: string, userId: string): string[] {
    const rows = this.db.sqlite
      .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
      .all(guildId, userId) as Array<{ role_id: string }>;
    return rows.map((r) => r.role_id);
  }

  private serializeMember(guildId: string, memberRow: GuildMemberRow, userRow: UserRow): Record<string, unknown> {
    return {
      user: this.toPartialUser(userRow),
      nick: memberRow.nick,
      avatar: memberRow.avatar_hash,
      banner: memberRow.banner_hash,
      accent_color: null,
      roles: this.getMemberRoleIds(guildId, memberRow.user_id),
      joined_at: toIsoTimestamp(memberRow.joined_at),
      mute: Boolean(memberRow.mute),
      deaf: Boolean(memberRow.deaf),
      communication_disabled_until: memberRow.communication_disabled_until
        ? toIsoTimestamp(memberRow.communication_disabled_until)
        : null,
    };
  }

  private disconnectActiveGuildVoice(guildId: string, targetUserId: string): void {
    if (!this.store) return;
    const vs = this.store.getUserVoiceState(targetUserId);
    if (!vs || vs.guildId !== guildId) return;
    const cleared = this.store.clearUserVoiceState(targetUserId);
    if (!cleared) return;
    this.bus?.emit('VOICE_STATE_UPDATE', {
      user_id: targetUserId,
      guild_id: guildId,
      channel_id: null,
      session_id: cleared.sessionId,
      deaf: cleared.deaf,
      mute: cleared.mute,
      self_deaf: cleared.selfDeaf,
      self_mute: cleared.selfMute,
      self_stream: false,
      self_video: false,
      suppress: cleared.suppress,
    });
  }

  /** Kicks a member from a guild (`KICK_MEMBERS`) and records `MEMBER_KICK` in `audit_logs`. */
  kickMember(
    actorId: string,
    guildId: string,
    targetUserId: string,
    options: { reason?: string | null } = {},
  ): void {
    const guild = this.assertGuildMember(guildId, actorId);
    assertPermission(this.db, guildId, null, actorId, PermissionBits.KICK_MEMBERS);
    this.assertCanActOnTarget(guild, actorId, targetUserId, 'kick');

    const member = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow | null;
    if (!member) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MEMBER, message: 'Unknown member' });
    }

    const user = this.getUserOrThrow(targetUserId);
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('DELETE FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .run(guildId, targetUserId);
      cleanupGuildThreadMemberships(this.db, guildId, targetUserId);
    });

    this.disconnectActiveGuildVoice(guildId, targetUserId);

    this.auditLog.record({
      guild_id: guildId,
      actor_id: actorId,
      action_type: AuditLogActionType.MEMBER_KICK,
      target_id: targetUserId,
      target_type: 'user',
      reason: options.reason ?? null,
    });

    this.bus?.emit('GUILD_MEMBER_REMOVE', {
      guild_id: guildId,
      user: this.toPartialUser(user) as unknown as Record<string, unknown>,
    });
  }

  /** Bans a user from a guild (`BAN_MEMBERS`), optionally purges recent messages, and records `MEMBER_BAN_ADD`. */
  async banMember(
    actorId: string,
    guildId: string,
    targetUserId: string,
    options: BanMemberOptions = {},
  ): Promise<void> {
    const guild = this.assertGuildMember(guildId, actorId);
    assertPermission(this.db, guildId, null, actorId, PermissionBits.BAN_MEMBERS);
    if (actorId === targetUserId) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Cannot ban yourself' });
    }
    if (targetUserId === guild.owner_id) {
      throw new MissingPermissionsError('Cannot ban the guild owner');
    }

    const targetUser = this.getUserOrThrow(targetUserId);
    const existingMember = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow | null;

    if (existingMember) {
      this.assertCanActOnTarget(guild, actorId, targetUserId, 'ban');
    }

    const rawSeconds =
      options.delete_message_seconds !== undefined
        ? options.delete_message_seconds
        : options.delete_message_days !== undefined
          ? options.delete_message_days * SECONDS_PER_DAY
          : 0;
    const effectiveDeleteSeconds = Math.max(0, Math.min(MAX_DELETE_MESSAGE_SECONDS, Math.trunc(rawSeconds)));

    const banReason = options.reason ?? options.audit_log_reason ?? null;
    const auditReason = options.audit_log_reason ?? (options.reason || null);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const deletedStorageKeys: string[] = [];
    const deletedByChannel = new Map<string, string[]>();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT OR REPLACE INTO guild_bans (guild_id, user_id, reason, banned_by, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(guildId, targetUserId, banReason, actorId, nowIso);

      if (existingMember) {
        this.db.sqlite
          .query('DELETE FROM guild_members WHERE guild_id = ? AND user_id = ?')
          .run(guildId, targetUserId);
        cleanupGuildThreadMemberships(this.db, guildId, targetUserId);
      }

      if (effectiveDeleteSeconds > 0) {
        const cutoffMs = nowMs - effectiveDeleteSeconds * 1000;
        const candidateMessages = this.db.sqlite
          .query(
            `SELECT m.id, m.channel_id, m.created_at
             FROM messages m
             JOIN channels c ON c.id = m.channel_id
             WHERE c.guild_id = ? AND m.author_id = ?`,
          )
          .all(guildId, targetUserId) as Array<{ id: string; channel_id: string; created_at: string }>;

        const toDeleteIds: string[] = [];
        for (const msg of candidateMessages) {
          const createdMs = parseTimestampMs(msg.created_at);
          const sfMs = snowflakeTimestampMs(msg.id);
          const effectiveMs =
            !Number.isNaN(createdMs) && !Number.isNaN(sfMs)
              ? Math.min(createdMs, sfMs)
              : !Number.isNaN(createdMs)
                ? createdMs
                : sfMs;
          if (!Number.isNaN(effectiveMs) && effectiveMs >= cutoffMs) {
            toDeleteIds.push(msg.id);
            const list = deletedByChannel.get(msg.channel_id) ?? [];
            list.push(msg.id);
            deletedByChannel.set(msg.channel_id, list);
          }
        }

        if (toDeleteIds.length > 0) {
          const placeholders = toDeleteIds.map(() => '?').join(', ');
          const attRows = this.db.sqlite
            .query(`SELECT storage_key FROM attachments WHERE message_id IN (${placeholders})`)
            .all(...toDeleteIds) as Array<{ storage_key: string }>;
          for (const att of attRows) {
            deletedStorageKeys.push(att.storage_key);
          }

          this.db.sqlite
            .query(`DELETE FROM messages WHERE id IN (${placeholders})`)
            .run(...toDeleteIds);

          for (const [channelId, deletedIds] of deletedByChannel) {
            const channelRow = this.db.sqlite
              .query('SELECT type, last_message_id FROM channels WHERE id = ?')
              .get(channelId) as { type: number; last_message_id: string | null } | null;
            if (!channelRow) continue;

            if (channelRow.last_message_id && deletedIds.includes(channelRow.last_message_id)) {
              const latest = this.db.sqlite
                .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY LENGTH(id) DESC, id DESC LIMIT 1')
                .get(channelId) as { id: string } | null;
              this.db.sqlite
                .query('UPDATE channels SET last_message_id = ? WHERE id = ?')
                .run(latest?.id ?? null, channelId);
            }

            if (channelRow.type === 10 || channelRow.type === 11 || channelRow.type === 12) {
              this.db.sqlite
                .query('UPDATE channels SET message_count = MAX(0, message_count - ?) WHERE id = ?')
                .run(deletedIds.length, channelId);
            }
          }
        }
      }
    });

    if (deletedStorageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(deletedStorageKeys);
    }

    for (const [channelId, ids] of deletedByChannel) {
      this.bus?.emit('MESSAGE_DELETE_BULK', {
        ids,
        channel_id: channelId,
        guild_id: guildId,
      });
    }

    if (existingMember) {
      this.disconnectActiveGuildVoice(guildId, targetUserId);
    }

    this.auditLog.record({
      guild_id: guildId,
      actor_id: actorId,
      action_type: AuditLogActionType.MEMBER_BAN_ADD,
      target_id: targetUserId,
      target_type: 'user',
      reason: auditReason,
      options: effectiveDeleteSeconds > 0 ? { delete_message_seconds: effectiveDeleteSeconds } : null,
    });

    const partial = this.toPartialUser(targetUser) as unknown as Record<string, unknown>;
    if (existingMember) {
      this.bus?.emit('GUILD_MEMBER_REMOVE', { guild_id: guildId, user: partial });
    }
    this.bus?.emit('GUILD_BAN_ADD', { guild_id: guildId, user: partial });
  }

  /** Unbans a user from a guild (`BAN_MEMBERS`) and records `MEMBER_BAN_REMOVE`. */
  unbanMember(
    actorId: string,
    guildId: string,
    targetUserId: string,
    options: { reason?: string | null } = {},
  ): void {
    this.assertGuildMember(guildId, actorId);
    assertPermission(this.db, guildId, null, actorId, PermissionBits.BAN_MEMBERS);
    const existing = this.db.sqlite
      .query('SELECT * FROM guild_bans WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as BanRow | null;
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_BAN, message: 'Unknown ban' });
    }

    const targetUser = this.getUserOrThrow(targetUserId);
    this.db.sqlite
      .query('DELETE FROM guild_bans WHERE guild_id = ? AND user_id = ?')
      .run(guildId, targetUserId);

    this.auditLog.record({
      guild_id: guildId,
      actor_id: actorId,
      action_type: AuditLogActionType.MEMBER_BAN_REMOVE,
      target_id: targetUserId,
      target_type: 'user',
      reason: options.reason ?? null,
    });

    this.bus?.emit('GUILD_BAN_REMOVE', {
      guild_id: guildId,
      user: this.toPartialUser(targetUser) as unknown as Record<string, unknown>,
    });
  }

  /** Lists all active bans in a guild (`BAN_MEMBERS`). */
  listBans(actorId: string, guildId: string): Array<{ reason: string | null; user: UserPartialResponse }> {
    this.assertGuildMember(guildId, actorId);
    assertPermission(this.db, guildId, null, actorId, PermissionBits.BAN_MEMBERS);
    const rows = this.db.sqlite
      .query(
        `SELECT gb.reason, u.id, u.username, u.discriminator, u.global_name, u.avatar_hash, u.flags, u.is_bot
         FROM guild_bans gb
         JOIN users u ON u.id = gb.user_id
         WHERE gb.guild_id = ?
         ORDER BY gb.created_at DESC`,
      )
      .all(guildId) as Array<{ reason: string | null } & UserRow>;
    return rows.map((row) => ({
      reason: row.reason,
      user: this.toPartialUser(row),
    }));
  }

  /** Fetches a single guild ban record (`BAN_MEMBERS`). */
  getBan(actorId: string, guildId: string, targetUserId: string): { reason: string | null; user: UserPartialResponse } {
    this.assertGuildMember(guildId, actorId);
    assertPermission(this.db, guildId, null, actorId, PermissionBits.BAN_MEMBERS);
    const row = this.db.sqlite
      .query(
        `SELECT gb.reason, u.id, u.username, u.discriminator, u.global_name, u.avatar_hash, u.flags, u.is_bot
         FROM guild_bans gb
         JOIN users u ON u.id = gb.user_id
         WHERE gb.guild_id = ? AND gb.user_id = ?`,
      )
      .get(guildId, targetUserId) as ({ reason: string | null } & UserRow) | null;
    if (!row) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_BAN, message: 'Unknown ban' });
    }
    return {
      reason: row.reason,
      user: this.toPartialUser(row),
    };
  }

  /** Updates a guild member (nickname, roles, voice mute/deaf, or communication timeout) and writes audit logs. */
  getMemberImages(guildId: string, userId: string): { avatar_hash: string | null; banner_hash: string | null } {
    return (
      (this.db.sqlite
        .query('SELECT avatar_hash, banner_hash FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(guildId, userId) as { avatar_hash: string | null; banner_hash: string | null } | null) ?? {
        avatar_hash: null,
        banner_hash: null,
      }
    );
  }

  updateMember(
    actorId: string,
    guildId: string,
    targetUserId: string,
    input: UpdateMemberInput,
    options: {
      reason?: string | null;
      /** Runs once the request is known to be allowed and before anything is stored; may throw to refuse it. */
      beforeCommit?: () => void;
    } = {},
  ): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, actorId);
    const targetMember = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow | null;
    if (!targetMember) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MEMBER, message: 'Unknown member' });
    }
    const targetUser = this.getUserOrThrow(targetUserId);
    const isSelf = actorId === targetUserId;
    const isOwner = guild.owner_id === actorId;

    let nextNick = targetMember.nick;
    if (input.nick !== undefined) {
      if (isSelf) {
        assertPermission(this.db, guildId, null, actorId, PermissionBits.CHANGE_NICKNAME);
      } else {
        assertPermission(this.db, guildId, null, actorId, PermissionBits.MANAGE_NICKNAMES);
        this.assertCanActOnTarget(guild, actorId, targetUserId, 'modify nickname for');
      }
      nextNick = input.nick === null || input.nick.trim() === '' ? null : input.nick.trim();
    }

    let nextMute = targetMember.mute;
    if (input.mute !== undefined) {
      assertPermission(this.db, guildId, null, actorId, PermissionBits.MUTE_MEMBERS);
      if (!isSelf) {
        this.assertCanActOnTarget(guild, actorId, targetUserId, 'mute');
      }
      nextMute = input.mute ? 1 : 0;
    }

    let nextDeaf = targetMember.deaf;
    if (input.deaf !== undefined) {
      assertPermission(this.db, guildId, null, actorId, PermissionBits.DEAFEN_MEMBERS);
      if (!isSelf) {
        this.assertCanActOnTarget(guild, actorId, targetUserId, 'deafen');
      }
      nextDeaf = input.deaf ? 1 : 0;
    }

    if (input.channel_id !== undefined) {
      assertPermission(this.db, guildId, null, actorId, PermissionBits.MOVE_MEMBERS);
      if (!isSelf) {
        this.assertCanActOnTarget(guild, actorId, targetUserId, 'move');
      }
    }

    let nextTimeout = targetMember.communication_disabled_until
      ? toIsoTimestamp(targetMember.communication_disabled_until)
      : null;
    let appliedActiveTimeout = false;
    if (input.communication_disabled_until !== undefined) {
      assertPermission(this.db, guildId, null, actorId, PermissionBits.MODERATE_MEMBERS);
      const targetPerms = computeBasePermissions(this.db, guildId, targetUserId);
      if (hasPermission(targetPerms, PermissionBits.ADMINISTRATOR)) {
        throw new MissingPermissionsError('Cannot timeout an administrator');
      }
      this.assertCanActOnTarget(guild, actorId, targetUserId, 'timeout');

      if (input.communication_disabled_until === null) {
        nextTimeout = null;
      } else {
        const parsedMs = Date.parse(input.communication_disabled_until);
        if (Number.isNaN(parsedMs)) {
          throw ValidationError.fromPath(
            'communication_disabled_until',
            'invalid_timeout_value',
            'Invalid ISO8601 communication_disabled_until timestamp',
          );
        }
        const diffMs = parsedMs - Date.now();
        if (diffMs <= 0) {
          nextTimeout = null;
        } else if (diffMs > MAX_TIMEOUT_MS) {
          throw ValidationError.fromPath(
            'communication_disabled_until',
            'timeout_cannot_exceed_365_days',
            'Timeout duration cannot exceed 365 days',
          );
        } else {
          nextTimeout = new Date(parsedMs).toISOString();
          appliedActiveTimeout = true;
        }
      }
    }

    const previousRoleIds = this.getMemberRoleIds(guildId, targetUserId);
    let nextRoleIds: string[] | null = null;
    let roleMap: Map<string, RoleRow> | null = null;
    if (input.roles !== undefined) {
      assertPermission(this.db, guildId, null, actorId, PermissionBits.MANAGE_ROLES);
      if (!isSelf) {
        this.assertCanActOnTarget(guild, actorId, targetUserId, 'manage roles for');
      }
      const requested = [...new Set(input.roles)].filter((id) => id !== guildId);
      const actorTop = this.getHighestRolePosition(guildId, actorId);
      const guildRoles = this.db.sqlite
        .query('SELECT id, guild_id, name, position FROM roles WHERE guild_id = ?')
        .all(guildId) as RoleRow[];
      roleMap = new Map(guildRoles.map((r) => [r.id, r]));

      for (const roleId of requested) {
        const role = roleMap.get(roleId);
        if (!role) {
          throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
        }
        if (!isOwner && !previousRoleIds.includes(roleId) && role.position >= actorTop) {
          throw new MissingPermissionsError();
        }
      }
      for (const prevRoleId of previousRoleIds) {
        if (!requested.includes(prevRoleId)) {
          const role = roleMap.get(prevRoleId);
          if (role && !isOwner && role.position >= actorTop) {
            throw new MissingPermissionsError();
          }
        }
      }
      nextRoleIds = requested;
    }

    options.beforeCommit?.();
    const previousVoiceChannelId = this.store?.getUserVoiceState(targetUserId)?.channelId ?? null;

    const prevSnapshot: Record<string, unknown> = {
      nick: targetMember.nick,
      mute: Boolean(targetMember.mute),
      deaf: Boolean(targetMember.deaf),
      communication_disabled_until: targetMember.communication_disabled_until
        ? toIsoTimestamp(targetMember.communication_disabled_until)
        : null,
    };

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `UPDATE guild_members
           SET nick = ?, mute = ?, deaf = ?, communication_disabled_until = ?, avatar_hash = ?, banner_hash = ?
           WHERE guild_id = ? AND user_id = ?`,
        )
        .run(
          nextNick,
          nextMute,
          nextDeaf,
          nextTimeout,
          input.avatar_hash !== undefined ? input.avatar_hash : targetMember.avatar_hash,
          input.banner_hash !== undefined ? input.banner_hash : targetMember.banner_hash,
          guildId,
          targetUserId,
        );

      if (nextRoleIds !== null) {
        this.db.sqlite
          .query('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ?')
          .run(guildId, targetUserId);
        const insertRole = this.db.sqlite.query(
          'INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)',
        );
        for (const roleId of nextRoleIds) {
          insertRole.run(guildId, targetUserId, roleId);
        }
      }
    });

    if (appliedActiveTimeout) {
      this.disconnectActiveGuildVoice(guildId, targetUserId);
    }

    const updatedMember = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow;
    const serialized = this.serializeMember(guildId, updatedMember, targetUser);

    const nextSnapshot: Record<string, unknown> = {
      nick: updatedMember.nick,
      mute: Boolean(updatedMember.mute),
      deaf: Boolean(updatedMember.deaf),
      communication_disabled_until: updatedMember.communication_disabled_until
        ? toIsoTimestamp(updatedMember.communication_disabled_until)
        : null,
    };

    const effectiveReason =
      options.reason ??
      (input.communication_disabled_until !== undefined ? input.timeout_reason?.trim() || null : null);

    const memberChanges = computeAuditLogChanges(prevSnapshot, nextSnapshot);
    if (memberChanges.length > 0) {
      this.auditLog.record({
        guild_id: guildId,
        actor_id: actorId,
        action_type: AuditLogActionType.MEMBER_UPDATE,
        target_id: targetUserId,
        target_type: 'user',
        changes: memberChanges,
        reason: effectiveReason,
      });
    }

    if (input.channel_id !== undefined && input.channel_id !== previousVoiceChannelId) {
      this.auditLog.record({
        guild_id: guildId,
        actor_id: actorId,
        action_type:
          input.channel_id === null ? AuditLogActionType.MEMBER_DISCONNECT : AuditLogActionType.MEMBER_MOVE,
        target_id: targetUserId,
        target_type: 'user',
        changes: computeAuditLogChanges({ channel_id: previousVoiceChannelId }, { channel_id: input.channel_id }),
        reason: options.reason ?? null,
      });
    }

    if (nextRoleIds !== null) {
      const prevSet = new Set(previousRoleIds);
      const nextSet = new Set(nextRoleIds);
      const addedRoles = nextRoleIds
        .filter((id) => !prevSet.has(id))
        .map((id) => ({ id, name: roleMap?.get(id)?.name ?? '' }));
      const removedRoles = previousRoleIds
        .filter((id) => !nextSet.has(id))
        .map((id) => ({ id, name: roleMap?.get(id)?.name ?? '' }));
      if (addedRoles.length > 0 || removedRoles.length > 0) {
        const roleChanges: Array<{ key: string; new_value: Array<{ id: string; name: string }> }> = [];
        if (addedRoles.length > 0) {
          roleChanges.push({ key: '$add', new_value: addedRoles });
        }
        if (removedRoles.length > 0) {
          roleChanges.push({ key: '$remove', new_value: removedRoles });
        }
        this.auditLog.record({
          guild_id: guildId,
          actor_id: actorId,
          action_type: AuditLogActionType.MEMBER_ROLE_UPDATE,
          target_id: targetUserId,
          target_type: 'user',
          changes: roleChanges,
          reason: options.reason ?? null,
        });
      }
    }

    this.bus?.emit('GUILD_MEMBER_UPDATE', {
      guild_id: guildId,
      ...serialized,
    } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });

    return serialized;
  }
}
