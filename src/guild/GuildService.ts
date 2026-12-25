// SPDX-License-Identifier: AGPL-3.0-or-later

import { getStickerRow, sanitizeCustomEmojis } from './Expressions';
import {
  extractMentions,
  assertEmbedFiles,
  linkAttachments,
  type MessageRow,
  type SendMessageInput,
  serializeMessageRows,
  toRichEmbeds,
} from '../message/MessageService';
import { randomBytes } from 'node:crypto';
import type { UserPartialResponse } from '../auth/AuthService';
import {
  APIErrorCodes,
  AuditLogActionType,
  ChannelFlags,
  ChannelOverwriteTypes,
  ChannelTypes,
  DEFAULT_PERMISSIONS,
  DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
  DEFAULT_THREAD_PERMISSIONS,
  ForumLayoutTypes,
  ForumSortOrderTypes,
  InviteTypes,
  MessageTypes,
  PermissionBits,
  PUBLIC_THREAD_CHANNEL_TYPES,
  ServerMessageFlags,
  TEXT_THREAD_PARENT_CHANNEL_TYPES,
  THREAD_AUTO_ARCHIVE_DURATIONS,
  THREAD_CHANNEL_TYPES,
  SENDABLE_MESSAGE_FLAGS,
  THREAD_ONLY_CHANNEL_TYPES,
  THREAD_PARENT_CHANNEL_TYPES,
  ThreadMemberFlags,
} from '../core/Constants';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  ValidationError,
} from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import {
  assertPermission,
  assertThreadAllowed,
  canAddThreadMember,
  canCreateThread,
  canDeleteThread,
  canJoinThread,
  canLeaveThread,
  canListArchivedThreads,
  canRemoveThreadMember,
  canViewThread,
  computeBasePermissions,
  computeChannelPermissions,
  hasPermission,
  isMemberTimedOut,
  isThreadModerator,
  parsePermissionBits,
  threadPatchRequirement,
  type ThreadActor,
  type ThreadActorContext,
} from '../permissions/Permissions';
import type { AssetService } from '../media/AssetService';
import type { AttachmentService } from '../media/AttachmentService';
import { AuditLogService, computeAuditLogChanges } from '../moderation/AuditLogService';
import { cleanupGuildThreadMemberships, ModerationService } from '../moderation/ModerationService';
import { assertCanDirectMessage } from '../social/DirectMessagePolicy';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';

export interface GuildServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  bus?: EventBus;
  auditLogService?: AuditLogService;
  attachmentService?: AttachmentService;
  assetService?: AssetService;
  store?: EphemeralStore;
}

export interface GuildRow {
  id: string;
  name: string;
  icon_hash: string | null;
  banner_hash: string | null;
  splash_hash: string | null;
  embed_splash_hash: string | null;
  owner_id: string;
  description: string | null;
  vanity_url_code: string | null;
  system_channel_id: string | null;
  system_channel_flags: number;
  rules_channel_id: string | null;
  afk_channel_id: string | null;
  afk_timeout: number;
  default_message_notifications: number;
  verification_level: number;
  explicit_content_filter: number;
  features_json: string;
  created_at: string;
}

interface RoleRow {
  id: string;
  guild_id: string;
  name: string;
  color: number;
  permissions: string;
  position: number;
  hoist: number;
  mentionable: number;
  hoist_position: number | null;
  icon_hash: string | null;
  unicode_emoji: string | null;
  created_at: string;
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

interface ChannelRow {
  id: string;
  type: number;
  guild_id: string | null;
  parent_id: string | null;
  owner_id: string | null;
  webhook_owner_id: string | null;
  name: string | null;
  topic: string | null;
  position: number;
  nsfw: number;
  rate_limit_per_user: number;
  bitrate: number | null;
  user_limit: number | null;
  rtc_region: string | null;
  flags: number;
  last_message_id: string | null;
  last_pin_timestamp: string | null;
  icon_hash: string | null;
  default_auto_archive_duration: number | null;
  default_thread_rate_limit_per_user: number | null;
  default_forum_layout: number | null;
  default_sort_order: number | null;
  default_reaction_emoji_json: string | null;
  thread_metadata_json: string | null;
  available_tags_json: string | null;
  applied_tags_json: string | null;
  message_count: number;
  member_count: number;
  starter_message_id: string | null;
  created_at: string;
}

interface ThreadMemberRow {
  thread_id: string;
  user_id: string;
  flags: number;
  join_timestamp: string;
}

interface InviteRow {
  code: string;
  type: number;
  guild_id: string | null;
  channel_id: string | null;
  inviter_id: string | null;
  max_uses: number;
  uses: number;
  max_age: number;
  temporary: number;
  expires_at: string | null;
  created_at: string;
}

export interface ForumTag {
  id: string;
  name: string;
  moderated: boolean;
  emoji_id: string | null;
  emoji_name: string | null;
}

export interface DefaultReactionEmoji {
  emoji_id: string | null;
  emoji_name: string | null;
}

export interface ThreadMetadata {
  archived: boolean;
  auto_archive_duration: number;
  archive_timestamp: string;
  locked: boolean;
  invitable?: boolean;
  create_timestamp: string;
}

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const MAX_FORUM_TAGS = 20;
const MAX_APPLIED_TAGS = 5;
const MAX_PINNED_THREADS_PER_FORUM = 1;
const MAX_GROUP_DM_OTHER_RECIPIENTS = 9;
/** New roles start at the bottom, where whoever may manage roles can still move and assign them. */
const NEW_ROLE_POSITION = 1;
const THREAD_MEMBER_COUNT_CAP = 50;

function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value.includes('T') && (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value))) {
    return value;
  }
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function generateInviteCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length];
  }
  return out;
}

function resolveTextThreadType(parentType: number, requestedType: number): number | null {
  if (parentType === ChannelTypes.GUILD_ANNOUNCEMENT) {
    return PUBLIC_THREAD_CHANNEL_TYPES.has(requestedType) ? ChannelTypes.ANNOUNCEMENT_THREAD : null;
  }
  if (parentType !== ChannelTypes.GUILD_TEXT || requestedType === ChannelTypes.ANNOUNCEMENT_THREAD) {
    return null;
  }
  return THREAD_CHANNEL_TYPES.has(requestedType) ? requestedType : null;
}

function publicThreadTypeFor(parentType: number): number {
  return parentType === ChannelTypes.GUILD_ANNOUNCEMENT
    ? ChannelTypes.ANNOUNCEMENT_THREAD
    : ChannelTypes.PUBLIC_THREAD;
}

function settableChannelFlags(type: number, parentType?: number | null): number {
  switch (type) {
    case ChannelTypes.PUBLIC_THREAD:
      return parentType != null && THREAD_ONLY_CHANNEL_TYPES.has(parentType) ? ChannelFlags.PINNED : 0;
    case ChannelTypes.GUILD_FORUM:
      return ChannelFlags.REQUIRE_TAG;
    case ChannelTypes.GUILD_MEDIA:
      return ChannelFlags.REQUIRE_TAG | ChannelFlags.HIDE_MEDIA_DOWNLOAD_OPTIONS;
    default:
      return 0;
  }
}

function isValidAutoArchiveDuration(value: number | undefined): boolean {
  if (value === undefined) return true;
  return (THREAD_AUTO_ARCHIVE_DURATIONS as ReadonlyArray<number>).includes(value);
}

/** Domain service managing guilds, roles, members, bans, invites, channels, threads, forums, and DMs. */
export class GuildService {
  private readonly db: AppDatabase;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly bus?: EventBus;
  private readonly auditLog: AuditLogService;
  private readonly attachmentService?: AttachmentService;
  private readonly assetService?: AssetService;
  private readonly moderation: ModerationService;

  private readonly store?: EphemeralStore;

  constructor(deps: GuildServiceDeps) {
    this.store = deps.store;
    this.db = deps.db;
    this.snowflakes = deps.snowflakes;
    this.bus = deps.bus;
    this.attachmentService = deps.attachmentService;
    this.assetService = deps.assetService;
    this.auditLog =
      deps.auditLogService ??
      new AuditLogService({
        db: deps.db,
        snowflakes: deps.snowflakes,
        bus: deps.bus,
      });
    this.moderation = new ModerationService({
      db: deps.db,
      snowflakes: deps.snowflakes,
      bus: deps.bus,
      auditLogService: this.auditLog,
      attachmentService: deps.attachmentService,
      store: deps.store,
    });
    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS guild_vanity_urls (
        guild_id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        updated_at TEXT NOT NULL
      )
    `);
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

  private getPartialUsersMap(userIds: string[]): Map<string, UserPartialResponse> {
    const map = new Map<string, UserPartialResponse>();
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db.sqlite
      .query(
        `SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id IN (${placeholders})`,
      )
      .all(...unique) as UserRow[];
    for (const row of rows) {
      map.set(row.id, this.toPartialUser(row));
    }
    return map;
  }

  private getGuildOrThrow(guildId: string): GuildRow {
    const guild = this.db.sqlite.query('SELECT * FROM guilds WHERE id = ?').get(guildId) as GuildRow | null;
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

  private getChannelOrThrow(channelId: string): ChannelRow {
    const channel = this.db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(channelId) as ChannelRow | null;
    if (!channel) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
    }
    return channel;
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

  private serializeRole(row: RoleRow): Record<string, unknown> {
    return {
      id: row.id,
      name: row.name,
      color: row.color,
      position: row.position,
      hoist_position: row.hoist_position,
      permissions: row.permissions,
      hoist: Boolean(row.hoist),
      mentionable: Boolean(row.mentionable),
      icon: row.icon_hash,
      unicode_emoji: row.unicode_emoji,
    };
  }

  private getChannelOverwrites(channelId: string): Array<{ id: string; type: number; allow: string; deny: string }> {
    const rows = this.db.sqlite
      .query('SELECT target_id, type, allow, deny FROM channel_overwrites WHERE channel_id = ?')
      .all(channelId) as Array<{ target_id: string; type: number; allow: string; deny: string }>;
    return rows.map((row) => ({
      id: row.target_id,
      type: row.type,
      allow: row.allow,
      deny: row.deny,
    }));
  }

  private serializeThreadMetadata(row: ChannelRow): ThreadMetadata {
    const parsed = safeJsonParse<Partial<ThreadMetadata>>(row.thread_metadata_json, {});
    const createdIso = toIsoTimestamp(parsed.create_timestamp ?? row.created_at);
    const meta: ThreadMetadata = {
      archived: Boolean(parsed.archived),
      auto_archive_duration: parsed.auto_archive_duration ?? DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
      archive_timestamp: toIsoTimestamp(parsed.archive_timestamp ?? createdIso),
      locked: Boolean(parsed.locked),
      create_timestamp: createdIso,
    };
    if (row.type === ChannelTypes.PRIVATE_THREAD) {
      meta.invitable = parsed.invitable ?? true;
    }
    return meta;
  }

  private serializeThreadMember(row: ThreadMemberRow, member?: Record<string, unknown>): Record<string, unknown> {
    return {
      id: row.thread_id,
      user_id: row.user_id,
      join_timestamp: toIsoTimestamp(row.join_timestamp),
      flags: row.flags,
      ...(member ? { member } : {}),
    };
  }

  private serializeChannel(row: ChannelRow, currentUserId?: string): Record<string, unknown> {
    if (THREAD_CHANNEL_TYPES.has(row.type)) {
      const parent = row.parent_id
        ? (this.db.sqlite.query('SELECT type FROM channels WHERE id = ?').get(row.parent_id) as {
            type: number;
          } | null)
        : null;
      const isForumPost = parent != null && THREAD_ONLY_CHANNEL_TYPES.has(parent.type);
      const threadMember = currentUserId
        ? (this.db.sqlite
            .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
            .get(row.id, currentUserId) as ThreadMemberRow | null)
        : null;
      const appliedTags = safeJsonParse<string[]>(row.applied_tags_json, []);
      return {
        id: row.id,
        type: row.type,
        guild_id: row.guild_id,
        parent_id: row.parent_id,
        owner_id: row.owner_id ?? row.webhook_owner_id,
        name: row.name,
        last_message_id: row.last_message_id,
        last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
        rate_limit_per_user: row.rate_limit_per_user,
        flags: row.flags,
        thread_metadata: this.serializeThreadMetadata(row),
        message_count: row.message_count,
        total_message_sent: row.message_count,
        member_count: Math.min(row.member_count, THREAD_MEMBER_COUNT_CAP),
        ...(isForumPost ? { applied_tags: appliedTags } : {}),
        ...(threadMember ? { member: this.serializeThreadMember(threadMember) } : {}),
      };
    }

    if (row.type === ChannelTypes.DM || row.type === ChannelTypes.GROUP_DM) {
      const recipientRows = this.db.sqlite
        .query('SELECT user_id FROM dm_recipients WHERE channel_id = ? ORDER BY rowid ASC')
        .all(row.id) as Array<{ user_id: string }>;
      const otherIds = currentUserId
        ? recipientRows.map((r) => r.user_id).filter((id) => id !== currentUserId)
        : recipientRows.map((r) => r.user_id);
      const userMap = this.getPartialUsersMap(otherIds);
      const recipients = otherIds.map((id) => userMap.get(id)).filter(Boolean);
      return {
        id: row.id,
        type: row.type,
        last_message_id: row.last_message_id,
        last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
        recipients,
        ...(row.type === ChannelTypes.GROUP_DM
          ? {
              name: row.name,
              icon: row.icon_hash,
              owner_id: row.owner_id,
            }
          : {}),
      };
    }

    const base: Record<string, unknown> = {
      id: row.id,
      type: row.type,
      guild_id: row.guild_id,
      parent_id: row.parent_id,
      name: row.name,
      topic: row.topic,
      position: row.position,
      nsfw: Boolean(row.nsfw),
      rate_limit_per_user: row.rate_limit_per_user,
      flags: row.flags,
      last_message_id: row.last_message_id,
      last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
      permission_overwrites: this.getChannelOverwrites(row.id),
    };

    if (row.type === ChannelTypes.GUILD_VOICE) {
      base.bitrate = row.bitrate ?? 64000;
      base.user_limit = row.user_limit ?? 0;
      base.rtc_region = row.rtc_region;
    }

    if (THREAD_PARENT_CHANNEL_TYPES.has(row.type)) {
      base.default_auto_archive_duration = row.default_auto_archive_duration;
      base.default_thread_rate_limit_per_user = row.default_thread_rate_limit_per_user ?? 0;
    }

    if (THREAD_ONLY_CHANNEL_TYPES.has(row.type)) {
      base.available_tags = safeJsonParse<ForumTag[]>(row.available_tags_json, []);
      base.default_reaction_emoji = safeJsonParse<DefaultReactionEmoji | null>(
        row.default_reaction_emoji_json,
        null,
      );
      base.default_sort_order = row.default_sort_order;
      base.default_forum_layout = row.default_forum_layout ?? ForumLayoutTypes.DEFAULT;
    }

    return base;
  }

  private serializeMember(guildId: string, memberRow: GuildMemberRow, userRow: UserRow): Record<string, unknown> {
    const roleRows = this.db.sqlite
      .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
      .all(guildId, memberRow.user_id) as Array<{ role_id: string }>;
    return {
      user: this.toPartialUser(userRow),
      nick: memberRow.nick,
      avatar: memberRow.avatar_hash,
      banner: memberRow.banner_hash,
      accent_color: null,
      roles: roleRows.map((r) => r.role_id),
      joined_at: toIsoTimestamp(memberRow.joined_at),
      mute: Boolean(memberRow.mute),
      deaf: Boolean(memberRow.deaf),
      communication_disabled_until: memberRow.communication_disabled_until
        ? toIsoTimestamp(memberRow.communication_disabled_until)
        : null,
    };
  }

  private listVisibleGuildChannels(guildId: string, userId: string): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query('SELECT * FROM channels WHERE guild_id = ? ORDER BY position ASC, id ASC')
      .all(guildId) as ChannelRow[];
    const nonThreadRows = rows.filter((c) => !THREAD_CHANNEL_TYPES.has(c.type));

    const visibleNonCategory = new Set<string>();
    const visibleParentIds = new Set<string>();
    for (const ch of nonThreadRows) {
      if (ch.type === ChannelTypes.GUILD_CATEGORY) continue;
      const perms = computeChannelPermissions(this.db, guildId, ch.id, userId);
      if (hasPermission(perms, PermissionBits.VIEW_CHANNEL)) {
        visibleNonCategory.add(ch.id);
        if (ch.parent_id) {
          visibleParentIds.add(ch.parent_id);
        }
      }
    }

    return nonThreadRows
      .filter((ch) => {
        if (ch.type === ChannelTypes.GUILD_CATEGORY) {
          const perms = computeChannelPermissions(this.db, guildId, ch.id, userId);
          return hasPermission(perms, PermissionBits.VIEW_CHANNEL) || visibleParentIds.has(ch.id);
        }
        return visibleNonCategory.has(ch.id);
      })
      .map((ch) => this.serializeChannel(ch, userId));
  }

  serializeGuild(
    guild: GuildRow,
    userId: string,
    options: { includeDetails?: boolean } = {},
  ): Record<string, unknown> {
    const permissions = computeBasePermissions(this.db, guild.id, userId).toString();
    const base: Record<string, unknown> = {
      id: guild.id,
      name: guild.name,
      icon: guild.icon_hash,
      banner: guild.banner_hash,
      splash: guild.splash_hash,
      embed_splash: guild.embed_splash_hash,
      owner_id: guild.owner_id,
      description: guild.description,
      vanity_url_code: guild.vanity_url_code,
      system_channel_id: guild.system_channel_id,
      system_channel_flags: guild.system_channel_flags,
      rules_channel_id: guild.rules_channel_id,
      afk_channel_id: guild.afk_channel_id,
      afk_timeout: guild.afk_timeout,
      default_message_notifications: guild.default_message_notifications,
      verification_level: guild.verification_level,
      explicit_content_filter: guild.explicit_content_filter,
      mfa_level: 0,
      nsfw: false,
      nsfw_level: 0,
      features: safeJsonParse<string[]>(guild.features_json, []),
      self_assignable_role_sections: this.getSelfAssignableRoleSections(guild.id),
      permissions,
    };

    if (options.includeDetails !== false) {
      const roleRows = this.db.sqlite
        .query('SELECT * FROM roles WHERE guild_id = ? ORDER BY position ASC, id ASC')
        .all(guild.id) as RoleRow[];
      const countRow = this.db.sqlite
        .query('SELECT COUNT(*) AS count FROM guild_members WHERE guild_id = ?')
        .get(guild.id) as { count: number };
      base.roles = roleRows.map((r) => this.serializeRole(r));
      base.channels = this.listVisibleGuildChannels(guild.id, userId);
      base.member_count = countRow.count;
    }

    return base;
  }

  private serializeMessage(row: MessageRow, viewerUserId?: string): Record<string, unknown> {
    const [message] = serializeMessageRows(this.db, [row], {
      viewerUserId,
      formatAttachmentUrl: this.attachmentService && ((attachment) => this.attachmentService!.formatAttachmentUrl(attachment)),
    });
    return { ...message, guild_id: row.guild_id };
  }

  private emitThreadEvent(
    type: 'THREAD_CREATE' | 'THREAD_UPDATE',
    payload: Record<string, unknown>,
    extra?: Record<string, unknown>,
  ): void {
    this.bus?.emit(
      type,
      (extra ? { ...payload, ...extra } : payload) as unknown as {
        id: string;
        type: number;
        guild_id: string;
        parent_id: string | null;
        [key: string]: unknown;
      },
    );
  }

  private emitChannelEvent(
    type: 'CHANNEL_CREATE' | 'CHANNEL_UPDATE',
    payload: Record<string, unknown>,
  ): void {
    this.bus?.emit(
      type,
      payload as unknown as { id: string; type: number; guild_id?: string | null; [key: string]: unknown },
    );
  }

  private syncThreadMemberCount(threadId: string): number {
    const count = (
      this.db.sqlite.query('SELECT COUNT(*) AS count FROM thread_members WHERE thread_id = ?').get(threadId) as {
        count: number;
      }
    ).count;
    this.db.sqlite.query('UPDATE channels SET member_count = ? WHERE id = ?').run(count, threadId);
    return count;
  }

  private validateRoleAssignment(
    userId: string,
    guildId: string,
    targetUserId: string,
    roleId: string,
  ): GuildMemberRow {
    const guild = this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    if (roleId === guildId) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Cannot assign or remove @everyone role' });
    }
    const role = this.db.sqlite
      .query('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
      .get(roleId, guildId) as RoleRow | null;
    if (!role) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
    }
    if (guild.owner_id !== userId && role.position >= this.getHighestRolePosition(guildId, userId)) {
      throw new MissingPermissionsError();
    }
    const member = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow | null;
    if (!member) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MEMBER, message: 'Unknown member' });
    }
    return member;
  }

  private buildThreadActor(guildId: string, parentChannelId: string, userId: string): ThreadActor & {
    isOwner: boolean;
  } {
    const guild = this.getGuildOrThrow(guildId);
    const permissions = computeChannelPermissions(this.db, guildId, parentChannelId, userId);
    return {
      permissions,
      isOwner: guild.owner_id === userId,
      timedOut: isMemberTimedOut(this.db, guildId, userId),
    };
  }

  private buildThreadActorContext(threadRow: ChannelRow, userId: string): ThreadActorContext {
    if (!threadRow.guild_id || !threadRow.parent_id) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL });
    }
    const actor = this.buildThreadActor(threadRow.guild_id, threadRow.parent_id, userId);
    const meta = this.serializeThreadMetadata(threadRow);
    const isMember = Boolean(
      this.db.sqlite
        .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(threadRow.id, userId),
    );
    return {
      ...actor,
      isThreadOwner: threadRow.owner_id === userId,
      isMember,
      thread: {
        type: threadRow.type,
        archived: meta.archived,
        locked: meta.locked,
        invitable: meta.invitable ?? true,
      },
    };
  }

  // ======================== GUILDS ========================

  createGuild(userId: string, input: { name: string; description?: string | null }): Record<string, unknown> {
    this.getUserOrThrow(userId);
    const guildId = this.snowflakes.generateString();
    const generalId = this.snowflakes.generateString();
    const voiceId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const defaultPerms = (DEFAULT_PERMISSIONS | DEFAULT_THREAD_PERMISSIONS).toString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO guilds (id, name, owner_id, description, system_channel_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(guildId, input.name.trim(), userId, input.description ?? null, generalId, nowIso);

      this.db.sqlite
        .query(
          `INSERT INTO roles (id, guild_id, name, color, permissions, position, hoist, mentionable, created_at)
           VALUES (?, ?, '@everyone', 0, ?, 0, 0, 0, ?)`,
        )
        .run(guildId, guildId, defaultPerms, nowIso);

      this.db.sqlite
        .query('INSERT INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
        .run(guildId, userId, nowIso);

      this.db.sqlite
        .query(
          `INSERT INTO channels (id, type, guild_id, name, position, created_at)
           VALUES (?, ?, ?, 'general', 0, ?)`,
        )
        .run(generalId, ChannelTypes.GUILD_TEXT, guildId, nowIso);

      this.db.sqlite
        .query(
          `INSERT INTO channels (id, type, guild_id, name, position, bitrate, user_limit, created_at)
           VALUES (?, ?, ?, 'General', 1, 64000, 0, ?)`,
        )
        .run(voiceId, ChannelTypes.GUILD_VOICE, guildId, nowIso);
    });

    const guild = this.getGuildOrThrow(guildId);
    const payload = this.serializeGuild(guild, userId, { includeDetails: true });
    this.bus?.emit('GUILD_CREATE', payload as { id: string; [key: string]: unknown });
    return payload;
  }

  listUserGuilds(userId: string): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query(
        `SELECT g.*
         FROM guilds g
         JOIN guild_members gm ON gm.guild_id = g.id
         WHERE gm.user_id = ?
         ORDER BY g.id ASC`,
      )
      .all(userId) as GuildRow[];
    return rows.map((guild) => this.serializeGuild(guild, userId, { includeDetails: false }));
  }

  getGuild(userId: string, guildId: string): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    return this.serializeGuild(guild, userId, { includeDetails: true });
  }

  updateGuild(
    userId: string,
    guildId: string,
    input: {
      name?: string;
      description?: string | null;
      system_channel_id?: string | null;
      system_channel_flags?: number;
      rules_channel_id?: string | null;
      afk_channel_id?: string | null;
      afk_timeout?: number;
      verification_level?: number;
      explicit_content_filter?: number;
      default_message_notifications?: number;
      icon_hash?: string | null;
      banner_hash?: string | null;
      splash_hash?: string | null;
      embed_splash_hash?: string | null;
    },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_GUILD);

    const beforeSnapshot: Record<string, unknown> = {
      name: guild.name,
      description: guild.description,
      system_channel_id: guild.system_channel_id,
      system_channel_flags: guild.system_channel_flags,
      rules_channel_id: guild.rules_channel_id,
      afk_channel_id: guild.afk_channel_id,
      afk_timeout: guild.afk_timeout,
      verification_level: guild.verification_level,
      explicit_content_filter: guild.explicit_content_filter,
      default_message_notifications: guild.default_message_notifications,
      icon_hash: guild.icon_hash,
      banner_hash: guild.banner_hash,
      splash_hash: guild.splash_hash,
    };

    for (const field of ['system_channel_id', 'rules_channel_id', 'afk_channel_id'] as const) {
      const channelId = input[field];
      if (
        channelId &&
        !this.db.sqlite.query('SELECT 1 FROM channels WHERE id = ? AND guild_id = ?').get(channelId, guildId)
      ) {
        throw ValidationError.fromPath(field, APIErrorCodes.INVALID_FORM_BODY, 'Channel must belong to this guild');
      }
    }

    const nextName = input.name !== undefined ? input.name.trim() : guild.name;
    const nextDescription = input.description !== undefined ? input.description : guild.description;
    const nextSystemChannelId =
      input.system_channel_id !== undefined ? input.system_channel_id : guild.system_channel_id;
    const nextSystemChannelFlags =
      input.system_channel_flags !== undefined ? input.system_channel_flags : guild.system_channel_flags;
    const nextRulesChannelId =
      input.rules_channel_id !== undefined ? input.rules_channel_id : guild.rules_channel_id;
    const nextAfkChannelId = input.afk_channel_id !== undefined ? input.afk_channel_id : guild.afk_channel_id;
    const nextAfkTimeout = input.afk_timeout !== undefined ? input.afk_timeout : guild.afk_timeout;
    const nextVerificationLevel =
      input.verification_level !== undefined ? input.verification_level : guild.verification_level;
    const nextExplicitContentFilter =
      input.explicit_content_filter !== undefined ? input.explicit_content_filter : guild.explicit_content_filter;
    const nextDefaultNotifs =
      input.default_message_notifications !== undefined
        ? input.default_message_notifications
        : guild.default_message_notifications;

    this.db.sqlite
      .query(
        `UPDATE guilds
         SET name = ?, description = ?, system_channel_id = ?, system_channel_flags = ?,
             rules_channel_id = ?, afk_channel_id = ?, afk_timeout = ?,
             verification_level = ?, explicit_content_filter = ?, default_message_notifications = ?,
             icon_hash = ?, banner_hash = ?, splash_hash = ?, embed_splash_hash = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextDescription,
        nextSystemChannelId,
        nextSystemChannelFlags,
        nextRulesChannelId,
        nextAfkChannelId,
        nextAfkTimeout,
        nextVerificationLevel,
        nextExplicitContentFilter,
        nextDefaultNotifs,
        input.icon_hash !== undefined ? input.icon_hash : guild.icon_hash,
        input.banner_hash !== undefined ? input.banner_hash : guild.banner_hash,
        input.splash_hash !== undefined ? input.splash_hash : guild.splash_hash,
        input.embed_splash_hash !== undefined ? input.embed_splash_hash : guild.embed_splash_hash,
        guildId,
      );

    const updated = this.getGuildOrThrow(guildId);
    const afterSnapshot: Record<string, unknown> = {
      name: updated.name,
      description: updated.description,
      system_channel_id: updated.system_channel_id,
      system_channel_flags: updated.system_channel_flags,
      rules_channel_id: updated.rules_channel_id,
      afk_channel_id: updated.afk_channel_id,
      afk_timeout: updated.afk_timeout,
      verification_level: updated.verification_level,
      explicit_content_filter: updated.explicit_content_filter,
      default_message_notifications: updated.default_message_notifications,
      icon_hash: updated.icon_hash,
      banner_hash: updated.banner_hash,
      splash_hash: updated.splash_hash,
    };
    const changes = computeAuditLogChanges(beforeSnapshot, afterSnapshot);
    if (changes.length > 0) {
      this.auditLog.record({
        guild_id: guildId,
        actor_id: userId,
        action_type: AuditLogActionType.GUILD_UPDATE,
        target_id: guildId,
        target_type: 'guild',
        changes,
        reason: auditLogReason ?? null,
      });
    }

    const payload = this.serializeGuild(updated, userId, { includeDetails: true });
    this.bus?.emit('GUILD_UPDATE', payload as { id: string; [key: string]: unknown });
    return payload;
  }

  private collectGuildAttachmentKeys(guildId: string): string[] {
    const rows = this.db.sqlite
      .query(
        `SELECT DISTINCT a.storage_key
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         JOIN channels c ON c.id = m.channel_id
         WHERE c.guild_id = ?`,
      )
      .all(guildId) as Array<{ storage_key: string }>;
    return rows.map((r) => r.storage_key);
  }

  private collectChannelAttachmentKeys(channelIds: string[]): string[] {
    if (channelIds.length === 0) return [];
    const placeholders = channelIds.map(() => '?').join(', ');
    const rows = this.db.sqlite
      .query(
        `SELECT DISTINCT a.storage_key
         FROM attachments a
         JOIN messages m ON m.id = a.message_id
         WHERE m.channel_id IN (${placeholders})`,
      )
      .all(...channelIds) as Array<{ storage_key: string }>;
    return rows.map((r) => r.storage_key);
  }

  private async performDeleteGuild(guildId: string): Promise<void> {
    const storageKeys = this.collectGuildAttachmentKeys(guildId);
    const images = this.assetService?.listGuildImages(guildId);
    this.db.sqlite.query('DELETE FROM guilds WHERE id = ?').run(guildId);
    if (storageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(storageKeys);
    }
    this.bus?.emit('GUILD_DELETE', { id: guildId });
    if (images) await this.assetService!.removeGuildImages(images);
  }

  async deleteGuild(userId: string, guildId: string): Promise<void> {
    const guild = this.getGuildOrThrow(guildId);
    if (guild.owner_id !== userId) {
      throw new MissingPermissionsError('Only the guild owner can delete the guild');
    }
    await this.performDeleteGuild(guildId);
  }

  /** Deletes a guild unconditionally on behalf of an instance admin or CLI command. */
  async deleteGuildAsAdmin(guildId: string): Promise<boolean> {
    const existing = this.db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(guildId) as { id: string } | null;
    if (!existing) {
      return false;
    }
    await this.performDeleteGuild(guildId);
    return true;
  }

  leaveGuild(userId: string, guildId: string): void {
    const guild = this.assertGuildMember(guildId, userId);
    if (guild.owner_id === userId) {
      throw new BadRequestError({
        code: APIErrorCodes.USER_OWNS_GUILDS,
        message: 'Guild owner cannot leave the guild; transfer ownership or delete the guild',
      });
    }
    const user = this.getUserOrThrow(userId);
    this.db.writeTransaction(() => {
      this.db.sqlite.query('DELETE FROM guild_members WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
      cleanupGuildThreadMemberships(this.db, guildId, userId);
    });
    this.bus?.emit('GUILD_MEMBER_REMOVE', {
      guild_id: guildId,
      user: this.toPartialUser(user) as unknown as Record<string, unknown>,
    });
  }

  // ======================== ROLES ========================

  listRoles(userId: string, guildId: string): Array<Record<string, unknown>> {
    this.assertGuildMember(guildId, userId);
    const rows = this.db.sqlite
      .query('SELECT * FROM roles WHERE guild_id = ? ORDER BY position ASC, id ASC')
      .all(guildId) as RoleRow[];
    return rows.map((r) => this.serializeRole(r));
  }

  createRole(
    userId: string,
    guildId: string,
    input: {
      name?: string;
      permissions?: string | number;
      color?: number;
      hoist?: boolean;
      mentionable?: boolean;
    },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    const basePerms = assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);

    let permissionsStr: string;
    if (input.permissions !== undefined) {
      const requestedBits = parsePermissionBits(input.permissions);
      if (guild.owner_id !== userId && (requestedBits & ~basePerms) !== 0n && !hasPermission(basePerms, PermissionBits.ADMINISTRATOR)) {
        throw new MissingPermissionsError();
      }
      permissionsStr = requestedBits.toString();
    } else {
      const everyone = this.db.sqlite
        .query('SELECT permissions FROM roles WHERE guild_id = ? AND id = ?')
        .get(guildId, guildId) as { permissions: string } | null;
      permissionsStr = everyone?.permissions ?? '0';
    }

    const roleId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();
    this.db.sqlite
      .query(
        `INSERT INTO roles (id, guild_id, name, color, permissions, position, hoist, mentionable, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        roleId,
        guildId,
        input.name?.trim() || 'new role',
        input.color ?? 0,
        permissionsStr,
        NEW_ROLE_POSITION,
        input.hoist ? 1 : 0,
        input.mentionable ? 1 : 0,
        nowIso,
      );

    const role = this.db.sqlite.query('SELECT * FROM roles WHERE id = ?').get(roleId) as RoleRow;
    const payload = this.serializeRole(role);
    this.auditLog.record({
      guild_id: guildId,
      actor_id: userId,
      action_type: AuditLogActionType.ROLE_CREATE,
      target_id: roleId,
      target_type: 'role',
      changes: computeAuditLogChanges(null, {
        name: role.name,
        color: role.color,
        permissions: role.permissions,
        hoist: Boolean(role.hoist),
        mentionable: Boolean(role.mentionable),
      }),
      reason: auditLogReason ?? null,
    });
    this.bus?.emit('GUILD_ROLE_CREATE', { guild_id: guildId, role: payload });
    return payload;
  }

  updateRole(
    userId: string,
    guildId: string,
    roleId: string,
    input: {
      name?: string;
      permissions?: string | number;
      color?: number;
      hoist?: boolean;
      mentionable?: boolean;
      position?: number;
      icon_hash?: string | null;
      unicode_emoji?: string | null;
    },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    const basePerms = assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    const role = this.db.sqlite
      .query('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
      .get(roleId, guildId) as RoleRow | null;
    if (!role) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
    }

    const isOwner = guild.owner_id === userId;
    if (!isOwner && role.id !== guildId) {
      const actorTop = this.getHighestRolePosition(guildId, userId);
      if (role.position >= actorTop) {
        throw new MissingPermissionsError('Cannot manage a role equal to or higher than your highest role');
      }
      if (input.position !== undefined && input.position >= actorTop) {
        throw new MissingPermissionsError('Cannot move a role to or above your highest role');
      }
    }

    let nextPermissions = role.permissions;
    if (input.permissions !== undefined) {
      const requested = parsePermissionBits(input.permissions);
      const current = parsePermissionBits(role.permissions);
      const added = requested & ~current;
      if (!isOwner && !hasPermission(basePerms, PermissionBits.ADMINISTRATOR) && (added & ~basePerms) !== 0n) {
        throw new MissingPermissionsError();
      }
      nextPermissions = requested.toString();
    }

    const prevSnapshot: Record<string, unknown> = {
      name: role.name,
      color: role.color,
      permissions: role.permissions,
      hoist: Boolean(role.hoist),
      mentionable: Boolean(role.mentionable),
      position: role.position,
    };

    this.db.sqlite
      .query(
        `UPDATE roles
         SET name = ?, color = ?, permissions = ?, hoist = ?, mentionable = ?, position = ?,
             icon_hash = ?, unicode_emoji = ?
         WHERE id = ? AND guild_id = ?`,
      )
      .run(
        input.name !== undefined ? input.name.trim() : role.name,
        input.color !== undefined ? input.color : role.color,
        nextPermissions,
        input.hoist !== undefined ? (input.hoist ? 1 : 0) : role.hoist,
        input.mentionable !== undefined ? (input.mentionable ? 1 : 0) : role.mentionable,
        input.position !== undefined && role.id !== guildId ? input.position : role.position,
        input.icon_hash !== undefined ? input.icon_hash : role.icon_hash,
        input.unicode_emoji !== undefined ? input.unicode_emoji : role.unicode_emoji,
        roleId,
        guildId,
      );

    const updated = this.db.sqlite.query('SELECT * FROM roles WHERE id = ?').get(roleId) as RoleRow;
    const payload = this.serializeRole(updated);
    const changes = computeAuditLogChanges(prevSnapshot, {
      name: updated.name,
      color: updated.color,
      permissions: updated.permissions,
      hoist: Boolean(updated.hoist),
      mentionable: Boolean(updated.mentionable),
      position: updated.position,
    });
    if (changes.length > 0) {
      this.auditLog.record({
        guild_id: guildId,
        actor_id: userId,
        action_type: AuditLogActionType.ROLE_UPDATE,
        target_id: roleId,
        target_type: 'role',
        changes,
        reason: auditLogReason ?? null,
      });
    }
    this.bus?.emit('GUILD_ROLE_UPDATE', { guild_id: guildId, role: payload });
    return payload;
  }

  modifyGuildRolePositions(
    userId: string,
    guildId: string,
    positions: Array<{ id: string; position?: number }>,
    auditLogReason?: string | null,
  ): Array<Record<string, unknown>> {
    const guild = this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    const isOwner = guild.owner_id === userId;
    const actorTop = isOwner ? Number.MAX_SAFE_INTEGER : this.getHighestRolePosition(guildId, userId);

    const updatedRoles: RoleRow[] = [];
    for (const item of positions) {
      if (item.id === guildId || item.position === undefined) {
        continue;
      }
      const role = this.db.sqlite
        .query('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
        .get(item.id, guildId) as RoleRow | null;
      if (!role) {
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
      }
      if (!isOwner && (role.position >= actorTop || item.position >= actorTop)) {
        throw new MissingPermissionsError('Cannot reorder roles at or above your highest role');
      }
      if (role.position === item.position) {
        continue;
      }
      this.db.sqlite
        .query('UPDATE roles SET position = ? WHERE id = ? AND guild_id = ?')
        .run(item.position, role.id, guildId);
      const updated = this.db.sqlite.query('SELECT * FROM roles WHERE id = ?').get(role.id) as RoleRow;
      updatedRoles.push(updated);
      this.auditLog.record({
        guild_id: guildId,
        actor_id: userId,
        action_type: AuditLogActionType.ROLE_UPDATE,
        target_id: role.id,
        target_type: 'role',
        changes: computeAuditLogChanges({ position: role.position }, { position: updated.position }),
        reason: auditLogReason ?? null,
      });
    }

    for (const updated of updatedRoles) {
      this.bus?.emit('GUILD_ROLE_UPDATE', { guild_id: guildId, role: this.serializeRole(updated) });
    }
    if (updatedRoles.length > 0) {
      this.bus?.emit('GUILD_ROLE_UPDATE_BULK', {
        guild_id: guildId,
        roles: updatedRoles.map((r) => this.serializeRole(r)),
      });
    }
    return this.listRoles(userId, guildId);
  }

  /** Returns how many members hold each role, excluding `@everyone`; roles without members map to 0. */
  getRoleMemberCounts(userId: string, guildId: string): Record<string, number> {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    const rows = this.db.sqlite
      .query(
        `SELECT r.id, COUNT(gm.user_id) AS member_count
         FROM roles r
         LEFT JOIN member_roles mr ON mr.role_id = r.id AND mr.guild_id = r.guild_id
         LEFT JOIN guild_members gm ON gm.guild_id = mr.guild_id AND gm.user_id = mr.user_id
         WHERE r.guild_id = ? AND r.id != ?
         GROUP BY r.id`,
      )
      .all(guildId, guildId) as Array<{ id: string; member_count: number }>;
    return Object.fromEntries(rows.map((row) => [row.id, row.member_count]));
  }

  /** Sets the member-list display order of hoisted roles without touching the permission hierarchy. */
  updateRoleHoistPositions(
    userId: string,
    guildId: string,
    positions: Array<{ id: string; hoist_position: number }>,
  ): void {
    const guild = this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    const isOwner = guild.owner_id === userId;
    const actorTop = isOwner ? Number.MAX_SAFE_INTEGER : this.getHighestRolePosition(guildId, userId);

    const changedIds = this.db.writeTransaction(() => {
      const changed: string[] = [];
      for (const item of positions) {
        const role = this.db.sqlite
          .query('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
          .get(item.id, guildId) as RoleRow | null;
        if (!role || role.id === guildId) {
          throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
        }
        if (role.hoist_position === item.hoist_position) continue;
        if (!isOwner && role.position >= actorTop) {
          throw new MissingPermissionsError('Cannot reorder roles at or above your highest role');
        }
        this.db.sqlite.query('UPDATE roles SET hoist_position = ? WHERE id = ?').run(item.hoist_position, role.id);
        changed.push(role.id);
      }
      return changed;
    });
    this.emitRolesUpdated(guildId, changedIds);
  }

  /** Clears every custom hoist position so hoisted roles fall back to hierarchy order. */
  resetRoleHoistPositions(userId: string, guildId: string): void {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    const changed = this.db.sqlite
      .query('SELECT id FROM roles WHERE guild_id = ? AND hoist_position IS NOT NULL')
      .all(guildId) as Array<{ id: string }>;
    this.db.sqlite.query('UPDATE roles SET hoist_position = NULL WHERE guild_id = ?').run(guildId);
    this.emitRolesUpdated(guildId, changed.map((role) => role.id));
  }

  private emitRolesUpdated(guildId: string, roleIds: string[]): void {
    if (roleIds.length === 0) return;
    const roles = roleIds.map((id) =>
      this.serializeRole(this.db.sqlite.query('SELECT * FROM roles WHERE id = ?').get(id) as RoleRow),
    );
    for (const role of roles) {
      this.bus?.emit('GUILD_ROLE_UPDATE', { guild_id: guildId, role });
    }
    this.bus?.emit('GUILD_ROLE_UPDATE_BULK', { guild_id: guildId, roles });
  }

  deleteRole(userId: string, guildId: string, roleId: string, auditLogReason?: string | null): void {
    const guild = this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);
    if (roleId === guildId) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Cannot delete @everyone role' });
    }
    const role = this.db.sqlite
      .query('SELECT * FROM roles WHERE id = ? AND guild_id = ?')
      .get(roleId, guildId) as RoleRow | null;
    if (!role) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
    }
    if (guild.owner_id !== userId && role.position >= this.getHighestRolePosition(guildId, userId)) {
      throw new MissingPermissionsError();
    }
    this.db.sqlite.query('DELETE FROM roles WHERE id = ? AND guild_id = ?').run(roleId, guildId);
    this.auditLog.record({
      guild_id: guildId,
      actor_id: userId,
      action_type: AuditLogActionType.ROLE_DELETE,
      target_id: roleId,
      target_type: 'role',
      changes: computeAuditLogChanges(
        {
          name: role.name,
          color: role.color,
          permissions: role.permissions,
          hoist: Boolean(role.hoist),
          mentionable: Boolean(role.mentionable),
        },
        null,
      ),
      reason: auditLogReason ?? null,
    });
    this.bus?.emit('GUILD_ROLE_DELETE', { guild_id: guildId, role_id: roleId });
  }

  // ======================== MEMBERS & BANS ========================

  listMembers(userId: string, guildId: string, limit = 100): Array<Record<string, unknown>> {
    this.assertGuildMember(guildId, userId);
    const clampedLimit = Math.max(1, Math.min(1000, limit));
    const rows = this.db.sqlite
      .query(
        `SELECT gm.*, u.username, u.discriminator, u.global_name, u.avatar_hash, u.flags AS user_flags, u.is_bot
         FROM guild_members gm
         JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ?
         ORDER BY gm.user_id ASC
         LIMIT ?`,
      )
      .all(guildId, clampedLimit) as Array<
      GuildMemberRow & {
        username: string;
        discriminator: string;
        global_name: string | null;
        avatar_hash: string | null;
        user_flags: number;
        is_bot: number;
      }
    >;
    return rows.map((row) =>
      this.serializeMember(guildId, row, {
        id: row.user_id,
        username: row.username,
        discriminator: row.discriminator,
        global_name: row.global_name,
        avatar_hash: row.avatar_hash,
        flags: row.user_flags,
        is_bot: row.is_bot,
      }),
    );
  }

  getMember(userId: string, guildId: string, targetUserId: string): Record<string, unknown> {
    this.assertGuildMember(guildId, userId);
    const memberRow = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, targetUserId) as GuildMemberRow | null;
    if (!memberRow) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MEMBER, message: 'Unknown member' });
    }
    const userRow = this.getUserOrThrow(targetUserId);
    return this.serializeMember(guildId, memberRow, userRow);
  }

  addMemberRole(
    userId: string,
    guildId: string,
    targetUserId: string,
    roleId: string,
    auditLogReason?: string | null,
  ): void {
    const member = this.validateRoleAssignment(userId, guildId, targetUserId, roleId);
    const res = this.db.sqlite
      .query('INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)')
      .run(guildId, targetUserId, roleId);
    if (res.changes > 0) {
      const role = this.db.sqlite.query('SELECT name FROM roles WHERE id = ?').get(roleId) as { name: string } | null;
      this.auditLog.record({
        guild_id: guildId,
        actor_id: userId,
        action_type: AuditLogActionType.MEMBER_ROLE_UPDATE,
        target_id: targetUserId,
        target_type: 'user',
        changes: [{ key: '$add', new_value: [{ id: roleId, name: role?.name ?? '' }] }],
        reason: auditLogReason ?? null,
      });
    }
    const user = this.getUserOrThrow(targetUserId);
    this.bus?.emit('GUILD_MEMBER_UPDATE', {
      guild_id: guildId,
      ...this.serializeMember(guildId, member, user),
    } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
  }

  removeMemberRole(
    userId: string,
    guildId: string,
    targetUserId: string,
    roleId: string,
    auditLogReason?: string | null,
  ): void {
    const member = this.validateRoleAssignment(userId, guildId, targetUserId, roleId);
    const res = this.db.sqlite
      .query('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?')
      .run(guildId, targetUserId, roleId);
    if (res.changes > 0) {
      const role = this.db.sqlite.query('SELECT name FROM roles WHERE id = ?').get(roleId) as { name: string } | null;
      this.auditLog.record({
        guild_id: guildId,
        actor_id: userId,
        action_type: AuditLogActionType.MEMBER_ROLE_UPDATE,
        target_id: targetUserId,
        target_type: 'user',
        changes: [{ key: '$remove', new_value: [{ id: roleId, name: role?.name ?? '' }] }],
        reason: auditLogReason ?? null,
      });
    }
    const user = this.getUserOrThrow(targetUserId);
    this.bus?.emit('GUILD_MEMBER_UPDATE', {
      guild_id: guildId,
      ...this.serializeMember(guildId, member, user),
    } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
  }

  kickMember(userId: string, guildId: string, targetUserId: string, auditLogReason?: string | null): void {
    this.moderation.kickMember(userId, guildId, targetUserId, { reason: auditLogReason });
  }

  async banMember(
    userId: string,
    guildId: string,
    targetUserId: string,
    reason?: string | null,
    options?: { delete_message_seconds?: number; delete_message_days?: number; audit_log_reason?: string | null },
  ): Promise<void> {
    await this.moderation.banMember(userId, guildId, targetUserId, {
      reason,
      delete_message_seconds: options?.delete_message_seconds,
      delete_message_days: options?.delete_message_days,
      audit_log_reason: options?.audit_log_reason,
    });
  }

  unbanMember(userId: string, guildId: string, targetUserId: string, auditLogReason?: string | null): void {
    this.moderation.unbanMember(userId, guildId, targetUserId, { reason: auditLogReason });
  }

  // ======================== INVITES ========================

  private countOnlineMembers(guildId: string): number {
    const members = this.db.sqlite.query('SELECT user_id FROM guild_members WHERE guild_id = ?').all(guildId) as Array<{
      user_id: string;
    }>;
    return members.filter(({ user_id: userId }) => {
      const status = this.store?.getPresence(userId)?.status ?? 'offline';
      return status !== 'offline' && status !== 'invisible';
    }).length;
  }

  private serializeInvite(invite: InviteRow, includeMetadata: boolean): Record<string, unknown> {
    const inviter = invite.inviter_id
      ? (this.db.sqlite
          .query('SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id = ?')
          .get(invite.inviter_id) as UserRow | null)
      : null;

    if (invite.type === InviteTypes.GROUP_DM && invite.channel_id) {
      const channel = this.getChannelOrThrow(invite.channel_id);
      const countRow = this.db.sqlite
        .query('SELECT COUNT(*) AS count FROM dm_recipients WHERE channel_id = ?')
        .get(channel.id) as { count: number };
      return {
        code: invite.code,
        type: InviteTypes.GROUP_DM,
        inviter: inviter ? this.toPartialUser(inviter) : null,
        expires_at: invite.expires_at ? toIsoTimestamp(invite.expires_at) : null,
        temporary: Boolean(invite.temporary),
        channel: { id: channel.id, name: channel.name, type: channel.type },
        member_count: countRow.count,
        ...(includeMetadata
          ? {
              created_at: toIsoTimestamp(invite.created_at),
              uses: invite.uses,
              max_uses: invite.max_uses,
            }
          : {}),
      };
    }

    const guild = invite.guild_id ? this.getGuildOrThrow(invite.guild_id) : null;
    const channel = invite.channel_id ? this.getChannelOrThrow(invite.channel_id) : null;
    const memberCount = guild
      ? ((
          this.db.sqlite
            .query('SELECT COUNT(*) AS count FROM guild_members WHERE guild_id = ?')
            .get(guild.id) as { count: number }
        ).count ?? 0)
      : 0;

    return {
      code: invite.code,
      type: InviteTypes.GUILD,
      inviter: inviter ? this.toPartialUser(inviter) : null,
      expires_at: invite.expires_at ? toIsoTimestamp(invite.expires_at) : null,
      temporary: Boolean(invite.temporary),
      guild: guild
        ? {
            id: guild.id,
            name: guild.name,
            icon: guild.icon_hash,
            banner: guild.banner_hash,
            splash: guild.splash_hash,
            features: safeJsonParse<string[]>(guild.features_json, []),
          }
        : null,
      channel: channel ? { id: channel.id, name: channel.name, type: channel.type } : null,
      member_count: memberCount,
      presence_count: guild ? this.countOnlineMembers(guild.id) : 0,
      ...(includeMetadata
        ? {
            created_at: toIsoTimestamp(invite.created_at),
            uses: invite.uses,
            max_uses: invite.max_uses,
            max_age: invite.max_age,
          }
        : {}),
    };
  }

  private getValidInviteOrThrow(code: string): InviteRow {
    const invite = this.db.sqlite.query('SELECT * FROM invites WHERE code = ?').get(code) as InviteRow | null;
    if (!invite) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_INVITE, message: 'Unknown invite' });
    }
    if (invite.expires_at) {
      const exp = Date.parse(invite.expires_at);
      if (!Number.isNaN(exp) && exp <= Date.now()) {
        this.db.sqlite.query('DELETE FROM invites WHERE code = ?').run(code);
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_INVITE, message: 'Invite has expired' });
      }
    }
    if (invite.max_uses > 0 && invite.uses >= invite.max_uses) {
      this.db.sqlite.query('DELETE FROM invites WHERE code = ?').run(code);
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_INVITE, message: 'Invite has reached maximum uses' });
    }
    return invite;
  }

  createChannelInvite(
    userId: string,
    channelId: string,
    input: { max_uses?: number | null; max_age?: number | null; temporary?: boolean | null; unique?: boolean | null },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const channel = this.getChannelOrThrow(channelId);
    if (!channel.guild_id) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE,
        message: 'Invites can only be created on guild channels',
      });
    }
    if (THREAD_CHANNEL_TYPES.has(channel.type) || channel.type === ChannelTypes.GUILD_CATEGORY) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE,
        message: 'Cannot create invite for this channel type',
      });
    }
    assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.CREATE_INSTANT_INVITE);

    const maxUses = input.max_uses ?? 0;
    const maxAge = input.max_age ?? 86400;
    const temporary = Boolean(input.temporary);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = maxAge > 0 ? new Date(now + maxAge * 1000).toISOString() : null;

    const code = generateInviteCode();
    this.db.sqlite
      .query(
        `INSERT INTO invites (code, type, guild_id, channel_id, inviter_id, max_uses, uses, max_age, temporary, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(
        code,
        InviteTypes.GUILD,
        channel.guild_id,
        channel.id,
        userId,
        maxUses,
        maxAge,
        temporary ? 1 : 0,
        expiresAt,
        createdAt,
      );

    const row = this.db.sqlite.query('SELECT * FROM invites WHERE code = ?').get(code) as InviteRow;
    this.auditLog.record({
      guild_id: channel.guild_id,
      actor_id: userId,
      action_type: AuditLogActionType.INVITE_CREATE,
      target_id: code,
      target_type: 'invite',
      options: {
        channel_id: channel.id,
        max_age: maxAge,
        max_uses: maxUses,
        temporary,
      },
      reason: auditLogReason ?? null,
    });
    const serialized = this.serializeInvite(row, true);
    this.bus?.emit('INVITE_CREATE', {
      guild_id: channel.guild_id,
      channel_id: channel.id,
      code,
      ...serialized,
    });
    return serialized;
  }

  private resolveVanityInvite(code: string): { guild: GuildRow; channel: ChannelRow | null; code: string } | null {
    const vanity = this.db.sqlite
      .query('SELECT guild_id, code FROM guild_vanity_urls WHERE code = ?')
      .get(code) as { guild_id: string; code: string } | null;
    if (!vanity) return null;

    const guild = this.getGuildOrThrow(vanity.guild_id);
    let channel: ChannelRow | null = null;
    if (guild.system_channel_id) {
      channel = this.db.sqlite
        .query('SELECT * FROM channels WHERE id = ? AND guild_id = ?')
        .get(guild.system_channel_id, guild.id) as ChannelRow | null;
    }
    if (!channel) {
      channel = this.db.sqlite
        .query('SELECT * FROM channels WHERE guild_id = ? AND type IN (?, ?) ORDER BY position ASC, id ASC LIMIT 1')
        .get(guild.id, ChannelTypes.GUILD_TEXT, ChannelTypes.GUILD_ANNOUNCEMENT) as ChannelRow | null;
    }
    if (!channel) {
      channel = this.db.sqlite
        .query('SELECT * FROM channels WHERE guild_id = ? AND type != ? ORDER BY position ASC, id ASC LIMIT 1')
        .get(guild.id, ChannelTypes.GUILD_CATEGORY) as ChannelRow | null;
    }
    return { guild, channel, code: vanity.code };
  }

  private serializeVanityInvite(vanity: { guild: GuildRow; channel: ChannelRow | null; code: string }): Record<string, unknown> {
    const memberCount =
      (
        this.db.sqlite
          .query('SELECT COUNT(*) AS count FROM guild_members WHERE guild_id = ?')
          .get(vanity.guild.id) as { count: number }
      ).count ?? 0;

    return {
      code: vanity.code,
      type: InviteTypes.GUILD,
      inviter: null,
      expires_at: null,
      temporary: false,
      guild: {
        id: vanity.guild.id,
        name: vanity.guild.name,
        icon: vanity.guild.icon_hash,
        banner: vanity.guild.banner_hash,
        splash: vanity.guild.splash_hash,
        features: safeJsonParse<string[]>(vanity.guild.features_json, []),
      },
      channel: vanity.channel
        ? { id: vanity.channel.id, name: vanity.channel.name, type: vanity.channel.type }
        : null,
      member_count: memberCount,
      presence_count: this.countOnlineMembers(vanity.guild.id),
    };
  }

  getGuildVanityUrl(userId: string, guildId: string): { code: string | null; uses: number } {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_GUILD);
    const row = this.db.sqlite
      .query('SELECT code FROM guild_vanity_urls WHERE guild_id = ?')
      .get(guildId) as { code: string } | null;
    return { code: row?.code ?? null, uses: 0 };
  }

  updateGuildVanityUrl(userId: string, guildId: string, code: string | null): { code: string | null; uses: number } {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_GUILD);

    if (code === null) {
      this.db.writeTransaction(() => {
        this.db.sqlite.query('DELETE FROM guild_vanity_urls WHERE guild_id = ?').run(guildId);
        this.db.sqlite.query('UPDATE guilds SET vanity_url_code = NULL WHERE id = ?').run(guildId);
      });
      this.emitGuildUpdate(guildId, userId);
      return { code: null, uses: 0 };
    }

    const existing = this.db.sqlite
      .query('SELECT guild_id FROM guild_vanity_urls WHERE code = ?')
      .get(code) as { guild_id: string } | null;
    if (existing && existing.guild_id !== guildId) {
      throw new ConflictError({ message: 'Vanity URL code is already in use' });
    }

    const nowIso = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO guild_vanity_urls (guild_id, code, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(guild_id) DO UPDATE SET code = excluded.code, updated_at = excluded.updated_at`,
        )
        .run(guildId, code, nowIso);
      this.db.sqlite.query('UPDATE guilds SET vanity_url_code = ? WHERE id = ?').run(code, guildId);
    });
    this.emitGuildUpdate(guildId, userId);
    return { code, uses: 0 };
  }

  deleteGuildVanityUrl(userId: string, guildId: string): void {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_GUILD);
    this.db.writeTransaction(() => {
      this.db.sqlite.query('DELETE FROM guild_vanity_urls WHERE guild_id = ?').run(guildId);
      this.db.sqlite.query('UPDATE guilds SET vanity_url_code = NULL WHERE id = ?').run(guildId);
    });
    this.emitGuildUpdate(guildId, userId);
  }

  getInvite(code: string): Record<string, unknown> {
    const existing = this.db.sqlite.query('SELECT * FROM invites WHERE code = ?').get(code) as InviteRow | null;
    if (!existing) {
      const vanity = this.resolveVanityInvite(code);
      if (vanity) {
        return this.serializeVanityInvite(vanity);
      }
    }
    const invite = this.getValidInviteOrThrow(code);
    return this.serializeInvite(invite, false);
  }

  /** Records that a non-member opened a guild from discovery or an invite. */
  startGuildVisit(userId: string, guildId: string, source: 'discovery' | 'invite'): Record<string, unknown> {
    if (this.db.sqlite.query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?').get(guildId, userId)) {
      return { guild_id: guildId, member: true, visit: null };
    }
    if (this.db.sqlite.query('SELECT 1 FROM guild_bans WHERE guild_id = ? AND user_id = ?').get(guildId, userId)) {
      throw new ForbiddenError({
        code: APIErrorCodes.USER_BANNED_FROM_GUILD,
        message: 'You are banned from this guild',
      });
    }
    const nowIso = new Date().toISOString();
    this.db.sqlite
      .query(
        `INSERT INTO user_guild_visits (user_id, guild_id, source_json, started_at, opened_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, guild_id) DO UPDATE SET
           source_json = excluded.source_json, opened_at = excluded.opened_at`,
      )
      .run(userId, guildId, JSON.stringify(source), nowIso, nowIso);
    const visit = this.db.sqlite
      .query('SELECT started_at, opened_at FROM user_guild_visits WHERE user_id = ? AND guild_id = ?')
      .get(userId, guildId) as { started_at: string; opened_at: string };
    return { guild_id: guildId, member: false, visit: { guild_id: guildId, source, ...visit } };
  }

  visitInvite(userId: string, code: string): Record<string, unknown> {
    const hasInviteRow = Boolean(this.db.sqlite.query('SELECT 1 FROM invites WHERE code = ?').get(code));
    const vanity = hasInviteRow ? null : this.resolveVanityInvite(code);
    const guildId = vanity ? vanity.guild.id : this.getValidInviteOrThrow(code).guild_id;
    if (!guildId) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_REQUEST, message: 'Unsupported invite type' });
    }
    return this.startGuildVisit(userId, guildId, 'invite');
  }

  /** Hands the guild to another human member. */
  transferOwnership(userId: string, guildId: string, newOwnerId: string): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    if (guild.owner_id !== userId) {
      throw new ForbiddenError({ message: 'Only the guild owner can transfer ownership' });
    }
    const target = this.db.sqlite
      .query(
        `SELECT u.is_bot, u.disabled FROM guild_members gm JOIN users u ON u.id = gm.user_id
         WHERE gm.guild_id = ? AND gm.user_id = ?`,
      )
      .get(guildId, newOwnerId) as { is_bot: number; disabled: number } | null;
    if (!target) throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MEMBER, message: 'Unknown member' });
    if (target.is_bot || target.disabled || newOwnerId === userId) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'This member cannot own the guild' });
    }
    this.db.sqlite.query('UPDATE guilds SET owner_id = ? WHERE id = ?').run(newOwnerId, guildId);
    return this.emitGuildUpdate(guildId, userId);
  }

  /** Broadcasts the current public guild state and returns it for `viewerUserId`. */
  emitGuildUpdate(guildId: string, viewerUserId: string): Record<string, unknown> {
    const payload = this.serializeGuild(this.getGuildOrThrow(guildId), viewerUserId, { includeDetails: true });
    this.bus?.emit('GUILD_UPDATE', { id: guildId, ...payload });
    return payload;
  }

  /** Lists threads of a channel that `userId` may view, filtered by name and archive state. */
  searchThreads(
    userId: string,
    channelId: string,
    options: { name?: string; archived?: boolean; limit: number; offset: number; ascending?: boolean },
  ): Record<string, unknown> {
    const parent = this.getChannelOrThrow(channelId);
    if (!parent.guild_id || !THREAD_PARENT_CHANNEL_TYPES.has(parent.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    this.assertGuildMember(parent.guild_id, userId);
    assertPermission(this.db, parent.guild_id, parent.id, userId, PermissionBits.VIEW_CHANNEL);
    const direction = options.ascending ? 'ASC' : 'DESC';
    const needle = options.name?.trim().toLocaleLowerCase() ?? '';
    const matching = (
      this.db.sqlite
        .query(`SELECT * FROM channels WHERE parent_id = ? ORDER BY LENGTH(id) ${direction}, id ${direction}`)
        .all(channelId) as ChannelRow[]
    ).filter(
      (row) =>
        THREAD_CHANNEL_TYPES.has(row.type) &&
        (row.name ?? '').toLocaleLowerCase().includes(needle) &&
        (options.archived === undefined || this.serializeThreadMetadata(row).archived === options.archived) &&
        canViewThread(this.buildThreadActorContext(row, userId)) === null,
    );
    const page = matching.slice(options.offset, options.offset + options.limit);
    const members = page
      .map(
        (row) =>
          this.db.sqlite
            .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
            .get(row.id, userId) as ThreadMemberRow | null,
      )
      .filter((row): row is ThreadMemberRow => row !== null)
      .map((row) => this.serializeThreadMember(row));
    return {
      threads: page.map((row) => this.serializeChannel(row, userId)),
      members,
      has_more: options.offset + page.length < matching.length,
      total_results: matching.length,
    };
  }

  /** Adds the user to a guild listed in discovery and returns whether they were already a member. */
  joinDiscoverableGuild(userId: string, guildId: string): { alreadyMember: boolean } {
    const user = this.getUserOrThrow(userId);
    const joined = this.db.writeTransaction(() => {
      const listed = this.db.sqlite
        .query('SELECT 1 FROM guild_discovery WHERE guild_id = ? AND listed = 1')
        .get(guildId);
      if (!listed) throw new NotFoundError({ message: 'Discoverable guild not found' });
      if (this.db.sqlite.query('SELECT 1 FROM guild_bans WHERE guild_id = ? AND user_id = ?').get(guildId, userId)) {
        throw new ForbiddenError({
          code: APIErrorCodes.USER_BANNED_FROM_GUILD,
          message: 'You are banned from this guild',
        });
      }
      const inserted = this.db.sqlite
        .query('INSERT OR IGNORE INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
        .run(guildId, userId, new Date().toISOString());
      this.db.sqlite.query('DELETE FROM user_guild_visits WHERE user_id = ? AND guild_id = ?').run(userId, guildId);
      if (inserted.changes === 0) return null;
      return this.db.sqlite
        .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(guildId, userId) as GuildMemberRow;
    });
    if (joined) {
      this.bus?.emit('GUILD_MEMBER_ADD', {
        guild_id: guildId,
        ...this.serializeMember(guildId, joined, user),
      } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
    }
    return { alreadyMember: joined === null };
  }

  /** Adds a bot after the caller checked the inviter's rights. */
  addBotMember(inviterId: string, guildId: string, botUserId: string, role: { name: string; permissions: bigint }): void {
    const bot = this.getUserOrThrow(botUserId);
    const guild = this.getGuildOrThrow(guildId);
    const roleId = role.permissions > 0n ? this.snowflakes.generateString() : null;
    this.db.writeTransaction(() => {
      const nowIso = new Date().toISOString();
      this.db.sqlite
        .query('INSERT INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
        .run(guildId, botUserId, nowIso);
      if (!roleId) return;
      // Never above the inviter, otherwise the bot could be used to manage people the inviter cannot.
      const top = this.db.sqlite.query('SELECT MAX(position) AS top FROM roles WHERE guild_id = ?').get(guildId) as { top: number | null };
      const position = guild.owner_id === inviterId ? (top.top ?? 0) + 1 : Math.max(1, this.getHighestRolePosition(guildId, inviterId));
      this.db.sqlite
        .query(
          `INSERT INTO roles (id, guild_id, name, permissions, position, bot_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(roleId, guildId, role.name, role.permissions.toString(), position, botUserId, nowIso);
      this.db.sqlite.query('INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)').run(guildId, botUserId, roleId);
    });
    if (roleId) {
      const row = this.db.sqlite.query('SELECT * FROM roles WHERE id = ?').get(roleId) as RoleRow;
      this.bus?.emit('GUILD_ROLE_CREATE', { guild_id: guildId, role: this.serializeRole(row) });
    }
    const member = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, botUserId) as GuildMemberRow;
    this.bus?.emit('GUILD_MEMBER_ADD', {
      guild_id: guildId,
      ...this.serializeMember(guildId, member, bot),
    } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
  }

  acceptInvite(userId: string, code: string): Record<string, unknown> {
    const user = this.getUserOrThrow(userId);
    const hasInviteRow = Boolean(this.db.sqlite.query('SELECT 1 FROM invites WHERE code = ?').get(code));
    if (!hasInviteRow) {
      const vanity = this.resolveVanityInvite(code);
      if (vanity) {
        const vanityResult = this.db.writeTransaction(() => {
          const banned = this.db.sqlite
            .query('SELECT 1 FROM guild_bans WHERE guild_id = ? AND user_id = ?')
            .get(vanity.guild.id, userId);
          if (banned) {
            throw new ForbiddenError({
              code: APIErrorCodes.USER_BANNED_FROM_GUILD,
              message: 'You are banned from this guild',
            });
          }

          const existingMember = this.db.sqlite
            .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
            .get(vanity.guild.id, userId) as GuildMemberRow | null;

          let joinedMember: GuildMemberRow | null = null;
          if (!existingMember) {
            const nowIso = new Date().toISOString();
            this.db.sqlite
              .query('INSERT INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
              .run(vanity.guild.id, userId, nowIso);
            joinedMember = this.db.sqlite
              .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
              .get(vanity.guild.id, userId) as GuildMemberRow;
          }

          return { guild: vanity.guild, joinedMember };
        });

        if (vanityResult.joinedMember) {
          const memberPayload = this.serializeMember(vanityResult.guild.id, vanityResult.joinedMember, user);
          this.bus?.emit('GUILD_MEMBER_ADD', {
            guild_id: vanityResult.guild.id,
            ...memberPayload,
          } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
        }
        return this.serializeVanityInvite(vanity);
      }
    }

    const result = this.db.writeTransaction(() => {
      const invite = this.getValidInviteOrThrow(code);
      if (invite.type !== InviteTypes.GUILD || !invite.guild_id) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_REQUEST, message: 'Unsupported invite type' });
      }
      const guild = this.getGuildOrThrow(invite.guild_id);
      const banned = this.db.sqlite
        .query('SELECT 1 FROM guild_bans WHERE guild_id = ? AND user_id = ?')
        .get(guild.id, userId);
      if (banned) {
        throw new ForbiddenError({
          code: APIErrorCodes.USER_BANNED_FROM_GUILD,
          message: 'You are banned from this guild',
        });
      }

      const existingMember = this.db.sqlite
        .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(guild.id, userId) as GuildMemberRow | null;

      let joinedMember: GuildMemberRow | null = null;
      if (!existingMember) {
        const nowIso = new Date().toISOString();
        this.db.sqlite
          .query('INSERT INTO guild_members (guild_id, user_id, joined_at) VALUES (?, ?, ?)')
          .run(guild.id, userId, nowIso);
        this.db.sqlite.query('UPDATE invites SET uses = uses + 1 WHERE code = ?').run(code);
        joinedMember = this.db.sqlite
          .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
          .get(guild.id, userId) as GuildMemberRow;
      }

      return { invite, guild, joinedMember };
    });

    if (result.joinedMember) {
      const memberPayload = this.serializeMember(result.guild.id, result.joinedMember, user);
      this.bus?.emit('GUILD_MEMBER_ADD', {
        guild_id: result.guild.id,
        ...memberPayload,
      } as { guild_id: string; user: Record<string, unknown>; [key: string]: unknown });
    }
    return this.serializeInvite(result.invite, false);
  }

  listChannelInvites(userId: string, channelId: string): Array<Record<string, unknown>> {
    const channel = this.getChannelOrThrow(channelId);
    if (!channel.guild_id) {
      throw new BadRequestError({ code: APIErrorCodes.CANNOT_EXECUTE_ON_DM });
    }
    assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_CHANNELS);
    const rows = this.db.sqlite
      .query('SELECT * FROM invites WHERE channel_id = ? ORDER BY created_at DESC')
      .all(channelId) as InviteRow[];
    return rows.map((row) => this.serializeInvite(row, true));
  }

  listGuildInvites(userId: string, guildId: string): Array<Record<string, unknown>> {
    this.assertGuildMember(guildId, userId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_GUILD);
    const rows = this.db.sqlite
      .query('SELECT * FROM invites WHERE guild_id = ? ORDER BY created_at DESC')
      .all(guildId) as InviteRow[];
    return rows.map((row) => this.serializeInvite(row, true));
  }

  deleteInvite(userId: string, code: string, auditLogReason?: string | null): void {
    const invite = this.db.sqlite.query('SELECT * FROM invites WHERE code = ?').get(code) as InviteRow | null;
    if (!invite) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_INVITE, message: 'Unknown invite' });
    }
    if (invite.guild_id) {
      const perms = computeChannelPermissions(this.db, invite.guild_id, invite.channel_id ?? '', userId);
      const basePerms = computeBasePermissions(this.db, invite.guild_id, userId);
      const canDelete =
        hasPermission(perms, PermissionBits.MANAGE_CHANNELS) ||
        hasPermission(basePerms, PermissionBits.MANAGE_GUILD);
      if (!canDelete) {
        throw new MissingPermissionsError();
      }
    } else {
      const isInviter = invite.inviter_id === userId;
      const isRecipient = invite.channel_id
        ? Boolean(
            this.db.sqlite
              .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
              .get(invite.channel_id, userId),
          )
        : false;
      if (!isInviter && !isRecipient) {
        throw new MissingAccessError();
      }
    }
    this.db.sqlite.query('DELETE FROM invites WHERE code = ?').run(code);
    this.bus?.emit('INVITE_DELETE', {
      guild_id: invite.guild_id,
      channel_id: invite.channel_id ?? '',
      code,
    });
    if (invite.guild_id) {
      this.auditLog.record({
        guild_id: invite.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.INVITE_DELETE,
        target_id: code,
        target_type: 'invite',
        options: {
          ...(invite.channel_id ? { channel_id: invite.channel_id } : {}),
          ...(invite.inviter_id ? { inviter_id: invite.inviter_id } : {}),
          uses: invite.uses,
        },
        reason: auditLogReason ?? null,
      });
    }
  }

  // ======================== CHANNELS & OVERWRITES ========================

  listGuildChannels(userId: string, guildId: string): Array<Record<string, unknown>> {
    this.assertGuildMember(guildId, userId);
    return this.listVisibleGuildChannels(guildId, userId);
  }

  createChannel(
    userId: string,
    guildId: string,
    input: {
      name: string;
      type?: number;
      topic?: string | null;
      parent_id?: string | null;
      position?: number;
      nsfw?: boolean;
      rate_limit_per_user?: number;
      bitrate?: number | null;
      user_limit?: number | null;
      rtc_region?: string | null;
      flags?: number;
      default_auto_archive_duration?: number | null;
      default_thread_rate_limit_per_user?: number;
      default_forum_layout?: number;
      default_sort_order?: number | null;
      default_reaction_emoji?: { emoji_id?: string | null; emoji_name?: string | null } | null;
      available_tags?: Array<{
        name: string;
        moderated?: boolean;
        emoji_id?: string | null;
        emoji_name?: string | null;
      }>;
      permission_overwrites?: Array<{
        id: string;
        type: number;
        allow?: string | number;
        deny?: string | number;
      }>;
    },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const guild = this.assertGuildMember(guildId, userId);
    const channelType = input.type ?? ChannelTypes.GUILD_TEXT;
    const allowedCreateTypes = new Set<number>([
      ChannelTypes.GUILD_TEXT,
      ChannelTypes.GUILD_VOICE,
      ChannelTypes.GUILD_CATEGORY,
      ChannelTypes.GUILD_ANNOUNCEMENT,
      ChannelTypes.GUILD_FORUM,
      ChannelTypes.GUILD_MEDIA,
    ]);
    if (!allowedCreateTypes.has(channelType)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE,
        message: 'Invalid guild channel type',
      });
    }

    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_CHANNELS);

    let parentChannel: ChannelRow | null = null;
    if (input.parent_id) {
      if (channelType === ChannelTypes.GUILD_CATEGORY) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'Categories cannot have a parent category',
        });
      }
      parentChannel = this.db.sqlite
        .query('SELECT * FROM channels WHERE id = ? AND guild_id = ?')
        .get(input.parent_id, guildId) as ChannelRow | null;
      if (!parentChannel || parentChannel.type !== ChannelTypes.GUILD_CATEGORY) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_CHANNEL_TYPE,
          message: 'Parent channel must be a category in the same guild',
        });
      }
    }

    let overwritesToInsert: Array<{ target_id: string; type: number; allow: string; deny: string }> = [];
    if (input.permission_overwrites) {
      const actorPerms = assertPermission(
        this.db,
        guildId,
        parentChannel?.id ?? null,
        userId,
        PermissionBits.MANAGE_ROLES,
      );
      overwritesToInsert = this.resolveOverwrites(guild, userId, actorPerms, input.permission_overwrites, []);
    } else if (parentChannel) {
      overwritesToInsert = this.db.sqlite
        .query('SELECT target_id, type, allow, deny FROM channel_overwrites WHERE channel_id = ?')
        .all(parentChannel.id) as Array<{ target_id: string; type: number; allow: string; deny: string }>;
    }

    if (!isValidAutoArchiveDuration(input.default_auto_archive_duration ?? undefined)) {
      throw new BadRequestError({
        code: APIErrorCodes.VALIDATION_ERROR,
        message: 'Invalid default_auto_archive_duration',
      });
    }

    const validFlagsMask = settableChannelFlags(channelType);
    const channelFlags = (input.flags ?? 0) & validFlagsMask;

    let availableTagsJson: string | null = null;
    if (THREAD_ONLY_CHANNEL_TYPES.has(channelType)) {
      const tags = this.resolveForumTags(input.available_tags ?? [], []);
      availableTagsJson = JSON.stringify(tags);
    }

    const maxPosRow = this.db.sqlite
      .query('SELECT MAX(position) AS max_pos FROM channels WHERE guild_id = ?')
      .get(guildId) as { max_pos: number | null };
    const nextPosition = input.position ?? (maxPosRow?.max_pos ?? -1) + 1;

    const channelId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO channels (
            id, type, guild_id, parent_id, name, topic, position, nsfw, rate_limit_per_user,
            bitrate, user_limit, rtc_region, flags,
            default_auto_archive_duration, default_thread_rate_limit_per_user,
            default_forum_layout, default_sort_order, default_reaction_emoji_json,
            available_tags_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          channelId,
          channelType,
          guildId,
          parentChannel?.id ?? null,
          input.name.trim(),
          input.topic ?? null,
          nextPosition,
          input.nsfw ? 1 : 0,
          input.rate_limit_per_user ?? 0,
          channelType === ChannelTypes.GUILD_VOICE ? (input.bitrate ?? 64000) : null,
          channelType === ChannelTypes.GUILD_VOICE ? (input.user_limit ?? 0) : null,
          channelType === ChannelTypes.GUILD_VOICE ? (input.rtc_region ?? null) : null,
          channelFlags,
          THREAD_PARENT_CHANNEL_TYPES.has(channelType) ? (input.default_auto_archive_duration ?? null) : null,
          THREAD_PARENT_CHANNEL_TYPES.has(channelType) ? (input.default_thread_rate_limit_per_user ?? 0) : null,
          THREAD_ONLY_CHANNEL_TYPES.has(channelType)
            ? (input.default_forum_layout ?? ForumLayoutTypes.DEFAULT)
            : null,
          THREAD_ONLY_CHANNEL_TYPES.has(channelType)
            ? (input.default_sort_order ?? ForumSortOrderTypes.LATEST_ACTIVITY)
            : null,
          input.default_reaction_emoji
            ? JSON.stringify({
                emoji_id: input.default_reaction_emoji.emoji_id ?? null,
                emoji_name: input.default_reaction_emoji.emoji_name ?? null,
              })
            : null,
          availableTagsJson,
          nowIso,
        );

      this.replaceOverwrites(channelId, overwritesToInsert);
    });

    const created = this.getChannelOrThrow(channelId);
    const payload = this.serializeChannel(created, userId);
    this.auditLog.record({
      guild_id: guildId,
      actor_id: userId,
      action_type: AuditLogActionType.CHANNEL_CREATE,
      target_id: channelId,
      target_type: 'channel',
      options: { type: channelType },
      changes: computeAuditLogChanges(null, {
        name: created.name,
        type: created.type,
        nsfw: Boolean(created.nsfw),
      }),
      reason: auditLogReason ?? null,
    });
    this.emitChannelEvent('CHANNEL_CREATE', payload);
    return payload;
  }

  /** Validates a full overwrite list. Nobody can newly allow a permission they lack themselves. */
  private resolveOverwrites(
    guild: GuildRow,
    userId: string,
    actorPerms: bigint,
    requested: Array<{ id: string; type: number; allow?: string | number; deny?: string | number }>,
    current: Array<{ id: string; allow: string }>,
  ): Array<{ target_id: string; type: number; allow: string; deny: string }> {
    const unrestricted = guild.owner_id === userId || hasPermission(actorPerms, PermissionBits.ADMINISTRATOR);
    const byTarget = new Map(requested.map((overwrite) => [overwrite.id, overwrite]));
    return [...byTarget.values()].map((overwrite) => {
      const allow = parsePermissionBits(overwrite.allow);
      const already = parsePermissionBits(current.find((entry) => entry.id === overwrite.id)?.allow);
      if (!unrestricted && (allow & ~already & ~actorPerms) !== 0n) throw new MissingPermissionsError();
      return {
        target_id: overwrite.id,
        type: overwrite.id === guild.id ? ChannelOverwriteTypes.ROLE : overwrite.type,
        allow: allow.toString(),
        deny: parsePermissionBits(overwrite.deny).toString(),
      };
    });
  }

  private replaceOverwrites(
    channelId: string,
    overwrites: Array<{ target_id: string; type: number; allow: string; deny: string }>,
  ): void {
    this.db.sqlite.query('DELETE FROM channel_overwrites WHERE channel_id = ?').run(channelId);
    const insert = this.db.sqlite.query(
      'INSERT INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)',
    );
    for (const row of overwrites) insert.run(channelId, row.target_id, row.type, row.allow, row.deny);
  }

  /** Gives new tags an id; tags sent with the id of an existing tag stay the same tag. */
  private resolveForumTags(
    requested: Array<{ id?: string; name: string; moderated?: boolean; emoji_id?: string | null; emoji_name?: string | null }>,
    current: ForumTag[],
  ): ForumTag[] {
    if (requested.length > MAX_FORUM_TAGS) {
      throw new BadRequestError({ code: APIErrorCodes.MAX_FORUM_TAGS });
    }
    const unused = new Set(current.map((tag) => tag.id));
    const names = new Set<string>();
    return requested.map((tag) => {
      const name = tag.name.trim();
      if (names.has(name.toLowerCase())) {
        throw new BadRequestError({ code: APIErrorCodes.FORUM_TAG_NAMES_MUST_BE_UNIQUE });
      }
      names.add(name.toLowerCase());
      return {
        id: tag.id && unused.delete(tag.id) ? tag.id : this.snowflakes.generateString(),
        name,
        moderated: Boolean(tag.moderated),
        emoji_id: tag.emoji_id ?? null,
        emoji_name: tag.emoji_name ?? null,
      };
    });
  }

  private assertChannelViewAccess(userId: string, channel: ChannelRow): void {
    if (channel.type === ChannelTypes.DM || channel.type === ChannelTypes.GROUP_DM) {
      const recipient = this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channel.id, userId);
      if (!recipient) {
        throw new MissingAccessError();
      }
      return;
    }

    if (!channel.guild_id) {
      throw new MissingAccessError();
    }

    if (THREAD_CHANNEL_TYPES.has(channel.type)) {
      const ctx = this.buildThreadActorContext(channel, userId);
      assertThreadAllowed(canViewThread(ctx));
      return;
    }

    assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.VIEW_CHANNEL);
  }

  getChannel(userId: string, channelId: string): Record<string, unknown> {
    const channel = this.getChannelOrThrow(channelId);
    this.assertChannelViewAccess(userId, channel);
    return this.serializeChannel(channel, userId);
  }

  getChannelPostData(userId: string, channelId: string): { starter_message: Record<string, unknown> | null; message_count: number } {
    const channel = this.getChannelOrThrow(channelId);
    this.assertChannelViewAccess(userId, channel);

    const countRow = this.db.sqlite
      .query('SELECT COUNT(*) AS count FROM messages WHERE channel_id = ?')
      .get(channelId) as { count: number };

    const starterRow = channel.starter_message_id
      ? (this.db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(channel.starter_message_id) as MessageRow | null)
      : (this.db.sqlite.query('SELECT * FROM messages WHERE channel_id = ? ORDER BY id ASC LIMIT 1').get(channelId) as MessageRow | null);

    return {
      starter_message: starterRow ? this.serializeMessage(starterRow) : null,
      message_count: countRow.count,
    };
  }

  /** Author and first message of several posts, which clients show as cards in forum and media channels. */
  listPostData(userId: string, channelId: string, threadIds: string[]): { threads: Record<string, unknown> } {
    const parent = this.getChannelOrThrow(channelId);
    this.assertChannelViewAccess(userId, parent);
    const threads: Record<string, unknown> = {};
    for (const threadId of new Set(threadIds)) {
      const thread = this.db.sqlite
        .query('SELECT owner_id, starter_message_id FROM channels WHERE id = ? AND parent_id = ? AND type = ?')
        .get(threadId, channelId, ChannelTypes.PUBLIC_THREAD) as {
        owner_id: string | null;
        starter_message_id: string | null;
      } | null;
      if (!thread) continue;
      const isMember = this.db.sqlite
        .query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(parent.guild_id, thread.owner_id);
      const first = this.db.sqlite
        .query('SELECT * FROM messages WHERE channel_id = ? AND id = ?')
        .get(threadId, thread.starter_message_id) as MessageRow | null;
      threads[threadId] = {
        owner: isMember ? this.getMember(userId, parent.guild_id!, thread.owner_id!) : null,
        first_message: first ? this.serializeMessage(first, userId) : null,
      };
    }
    return { threads };
  }

  updateChannel(
    userId: string,
    channelId: string,
    input: Record<string, unknown>,
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const channel = this.getChannelOrThrow(channelId);

    if (THREAD_CHANNEL_TYPES.has(channel.type)) {
      return this.updateThread(userId, channel, input, auditLogReason);
    }

    if (channel.type === ChannelTypes.GROUP_DM) {
      const recipient = this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channelId, userId);
      if (!recipient) {
        throw new MissingAccessError();
      }
      const nextName = input.name !== undefined ? (input.name as string | null) : channel.name;
      const nextIcon = input.icon_hash !== undefined ? (input.icon_hash as string | null) : channel.icon_hash;
      const nextOwner = typeof input.owner_id === 'string' ? input.owner_id : channel.owner_id;
      if (nextOwner !== channel.owner_id) {
        if (channel.owner_id !== userId) throw new MissingPermissionsError('Only the group DM owner can transfer it');
        if (
          !this.db.sqlite.query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?').get(channelId, nextOwner)
        ) {
          throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_USER });
        }
      }
      this.db.sqlite
        .query('UPDATE channels SET name = ?, icon_hash = ?, owner_id = ? WHERE id = ?')
        .run(nextName, nextIcon, nextOwner, channelId);
      const updated = this.getChannelOrThrow(channelId);
      this.emitChannelEvent('CHANNEL_UPDATE', this.serializeChannel(updated));
      return this.serializeChannel(updated, userId);
    }

    if (!channel.guild_id) {
      throw new BadRequestError({ code: APIErrorCodes.CANNOT_EXECUTE_ON_DM });
    }

    const actorPerms = assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_CHANNELS);

    const nextType = typeof input.type === 'number' ? input.type : channel.type;
    const convertible: number[] = [ChannelTypes.GUILD_TEXT, ChannelTypes.GUILD_ANNOUNCEMENT];
    if (nextType !== channel.type && !(convertible.includes(nextType) && convertible.includes(channel.type))) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE,
        message: 'Only text and announcement channels can be converted into each other',
      });
    }
    if (!isValidAutoArchiveDuration((input.default_auto_archive_duration as number | null | undefined) ?? undefined)) {
      throw new BadRequestError({
        code: APIErrorCodes.VALIDATION_ERROR,
        message: 'Invalid default_auto_archive_duration',
      });
    }
    const overwrites = Array.isArray(input.permission_overwrites)
      ? this.resolveOverwrites(
          this.getGuildOrThrow(channel.guild_id),
          userId,
          assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_ROLES) & actorPerms,
          input.permission_overwrites as Parameters<GuildService['resolveOverwrites']>[3],
          this.getChannelOverwrites(channel.id),
        )
      : null;

    if (input.parent_id !== undefined && input.parent_id !== null) {
      if (channel.type === ChannelTypes.GUILD_CATEGORY) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'Categories cannot have a parent category',
        });
      }
      const parentId = String(input.parent_id);
      const parentChannel = this.db.sqlite
        .query('SELECT id, type, guild_id FROM channels WHERE id = ?')
        .get(parentId) as { id: string; type: number; guild_id: string | null } | null;
      if (!parentChannel) {
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown parent category' });
      }
      if (parentChannel.guild_id !== channel.guild_id || parentChannel.type !== ChannelTypes.GUILD_CATEGORY) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_CHANNEL_TYPE,
          message: 'Parent channel must be a category in the same guild',
        });
      }
    }

    const nextName = typeof input.name === 'string' ? input.name.trim() : channel.name;
    const nextTopic = input.topic !== undefined ? (input.topic as string | null) : channel.topic;
    const requestedNsfw = input.nsfw_override !== undefined ? input.nsfw_override : input.nsfw;
    const nextNsfw = requestedNsfw !== undefined ? (requestedNsfw ? 1 : 0) : channel.nsfw;
    const nextSlowmode =
      input.rate_limit_per_user !== undefined ? ((input.rate_limit_per_user as number | null) ?? 0) : channel.rate_limit_per_user;
    const nextPosition = typeof input.position === 'number' ? input.position : channel.position;
    const nextParentId = input.parent_id !== undefined ? (input.parent_id as string | null) : channel.parent_id;
    const nextFlags =
      typeof input.flags === 'number' ? input.flags & settableChannelFlags(channel.type) : channel.flags;
    const nextBitrate =
      typeof input.bitrate === 'number' && channel.type === ChannelTypes.GUILD_VOICE
        ? input.bitrate
        : channel.bitrate;
    const nextUserLimit =
      typeof input.user_limit === 'number' && channel.type === ChannelTypes.GUILD_VOICE
        ? input.user_limit
        : channel.user_limit;
    const isVoice = channel.type === ChannelTypes.GUILD_VOICE;
    const isThreadParent = THREAD_PARENT_CHANNEL_TYPES.has(channel.type);
    const isForum = THREAD_ONLY_CHANNEL_TYPES.has(channel.type);
    const pick = <T>(applies: boolean, field: string, current: T): T =>
      applies && input[field] !== undefined ? (input[field] as T) : current;
    const nextTagsJson =
      isForum && Array.isArray(input.available_tags)
        ? JSON.stringify(
            this.resolveForumTags(
              input.available_tags as Parameters<GuildService['resolveForumTags']>[0],
              safeJsonParse<ForumTag[]>(channel.available_tags_json, []),
            ),
          )
        : channel.available_tags_json;
    const reaction = input.default_reaction_emoji as DefaultReactionEmoji | null | undefined;
    const nextReactionJson =
      isForum && reaction !== undefined
        ? reaction && JSON.stringify({ emoji_id: reaction.emoji_id ?? null, emoji_name: reaction.emoji_name ?? null })
        : channel.default_reaction_emoji_json;

    this.db.sqlite
      .query(
        `UPDATE channels
         SET type = ?, rtc_region = ?, default_auto_archive_duration = ?, default_thread_rate_limit_per_user = ?,
             default_forum_layout = ?, default_sort_order = ?, available_tags_json = ?, default_reaction_emoji_json = ?
         WHERE id = ?`,
      )
      .run(
        nextType,
        pick(isVoice, 'rtc_region', channel.rtc_region),
        pick(isThreadParent, 'default_auto_archive_duration', channel.default_auto_archive_duration),
        pick(isThreadParent, 'default_thread_rate_limit_per_user', channel.default_thread_rate_limit_per_user),
        pick(isForum, 'default_forum_layout', channel.default_forum_layout),
        pick(isForum, 'default_sort_order', channel.default_sort_order),
        nextTagsJson,
        nextReactionJson,
        channelId,
      );
    if (overwrites) this.db.writeTransaction(() => this.replaceOverwrites(channelId, overwrites));

    this.db.sqlite
      .query(
        `UPDATE channels
         SET name = ?, topic = ?, nsfw = ?, rate_limit_per_user = ?, position = ?, parent_id = ?, flags = ?, bitrate = ?, user_limit = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextTopic,
        nextNsfw,
        nextSlowmode,
        nextPosition,
        nextParentId,
        nextFlags,
        nextBitrate,
        nextUserLimit,
        channelId,
      );

    const updated = this.getChannelOrThrow(channelId);
    const changes = computeAuditLogChanges(
      {
        type: channel.type,
        name: channel.name,
        topic: channel.topic,
        nsfw: Boolean(channel.nsfw),
        rate_limit_per_user: channel.rate_limit_per_user,
        position: channel.position,
        parent_id: channel.parent_id,
        bitrate: channel.bitrate,
        user_limit: channel.user_limit,
      },
      {
        type: updated.type,
        name: updated.name,
        topic: updated.topic,
        nsfw: Boolean(updated.nsfw),
        rate_limit_per_user: updated.rate_limit_per_user,
        position: updated.position,
        parent_id: updated.parent_id,
        bitrate: updated.bitrate,
        user_limit: updated.user_limit,
      },
    );
    if (changes.length > 0) {
      this.auditLog.record({
        guild_id: channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.CHANNEL_UPDATE,
        target_id: channelId,
        target_type: 'channel',
        options: { type: channel.type },
        changes,
        reason: auditLogReason ?? null,
      });
    }
    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
    return payload;
  }

  modifyGuildChannelPositions(
    userId: string,
    guildId: string,
    positions: Array<{
      id: string;
      position?: number | null;
      parent_id?: string | null;
      lock_permissions?: boolean | null;
      preceding_sibling_id?: string | null;
    }>,
    auditLogReason?: string | null,
  ): void {
    this.getGuildOrThrow(guildId);
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_CHANNELS);

    if (positions.length === 0) {
      return;
    }

    const { moved, changed } = this.db.writeTransaction(() =>
      this.applyChannelPositions(userId, guildId, positions, auditLogReason),
    );
    for (const channelId of moved) {
      this.emitChannelEvent('CHANNEL_UPDATE', this.serializeChannel(this.getChannelOrThrow(channelId), userId));
    }
    if (changed.length > 0) {
      this.bus?.emit('CHANNEL_UPDATE_BULK', {
        guild_id: guildId,
        channels: changed.map((channelId) => this.serializeChannel(this.getChannelOrThrow(channelId), userId)),
      });
    }
  }

  /** Puts a channel directly behind a sibling, or first in its category, and renumbers the guild. */
  private placeChannelAfter(guildId: string, channelId: string, parentId: string | null, siblingId: string | null): string[] {
    const rows = this.db.sqlite
      .query('SELECT id, parent_id, position FROM channels WHERE guild_id = ? AND type NOT IN (?, ?, ?) ORDER BY position ASC, id ASC')
      .all(guildId, ChannelTypes.ANNOUNCEMENT_THREAD, ChannelTypes.PUBLIC_THREAD, ChannelTypes.PRIVATE_THREAD) as Array<{
      id: string;
      parent_id: string | null;
      position: number;
    }>;
    const order = rows.filter((row) => row.id !== channelId);
    const siblingIndex = siblingId ? order.findIndex((row) => row.id === siblingId) : -1;
    const firstInParent = order.findIndex((row) => row.parent_id === parentId);
    const target = siblingIndex >= 0 ? siblingIndex + 1 : firstInParent >= 0 ? firstInParent : order.length;
    order.splice(target, 0, rows.find((row) => row.id === channelId)!);
    const changed: string[] = [];
    for (const [position, row] of order.entries()) {
      if (row.position === position) continue;
      this.db.sqlite.query('UPDATE channels SET position = ? WHERE id = ?').run(position, row.id);
      changed.push(row.id);
    }
    return changed;
  }

  private applyChannelPositions(
    userId: string,
    guildId: string,
    positions: Parameters<GuildService['modifyGuildChannelPositions']>[2],
    auditLogReason?: string | null,
  ): { moved: string[]; changed: string[] } {
    const moved: string[] = [];
    const allChanged = new Set<string>();

    for (const item of positions) {
      const channel = this.getChannelOrThrow(item.id);
      if (channel.guild_id !== guildId) {
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
      }

      let nextParentId = channel.parent_id;
      if (item.parent_id !== undefined) {
        if (item.parent_id !== null) {
          if (channel.type === ChannelTypes.GUILD_CATEGORY) {
            throw new BadRequestError({
              code: APIErrorCodes.BAD_REQUEST,
              message: 'Categories cannot have a parent category',
            });
          }
          const parentChannel = this.db.sqlite
            .query('SELECT id, type, guild_id FROM channels WHERE id = ?')
            .get(String(item.parent_id)) as { id: string; type: number; guild_id: string | null } | null;
          if (!parentChannel) {
            throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown parent category' });
          }
          if (parentChannel.guild_id !== guildId || parentChannel.type !== ChannelTypes.GUILD_CATEGORY) {
            throw new BadRequestError({
              code: APIErrorCodes.INVALID_CHANNEL_TYPE,
              message: 'Parent channel must be a category in the same guild',
            });
          }
          nextParentId = parentChannel.id;
        } else {
          nextParentId = null;
        }
      }

      this.db.sqlite.query('UPDATE channels SET parent_id = ? WHERE id = ?').run(nextParentId, channel.id);
      if (typeof item.position === 'number') {
        this.db.sqlite.query('UPDATE channels SET position = ? WHERE id = ?').run(item.position, channel.id);
      } else if (item.preceding_sibling_id !== undefined) {
        const siblingId = item.preceding_sibling_id === null ? null : String(item.preceding_sibling_id);
        for (const id of this.placeChannelAfter(guildId, channel.id, nextParentId, siblingId)) allChanged.add(id);
      }
      const parentChanged = nextParentId !== channel.parent_id;
      if (item.lock_permissions && nextParentId && parentChanged) {
        this.replaceOverwrites(
          channel.id,
          this.getChannelOverwrites(nextParentId).map(({ id, ...overwrite }) => ({ target_id: id, ...overwrite })),
        );
      }

      const updated = this.getChannelOrThrow(channel.id);
      const changes = computeAuditLogChanges(
        { position: channel.position, parent_id: channel.parent_id },
        { position: updated.position, parent_id: updated.parent_id },
      );
      if (changes.length > 0) {
        this.auditLog.record({
          guild_id: guildId,
          actor_id: userId,
          action_type: AuditLogActionType.CHANNEL_UPDATE,
          target_id: channel.id,
          target_type: 'channel',
          options: { type: channel.type },
          changes,
          reason: auditLogReason ?? null,
        });
      }
      if (parentChanged || updated.position !== channel.position) {
        moved.push(channel.id);
        allChanged.add(channel.id);
      }
    }
    return { moved: [...new Set(moved)], changed: [...allChanged] };
  }

  async deleteChannel(userId: string, channelId: string, auditLogReason?: string | null): Promise<void> {
    const channel = this.getChannelOrThrow(channelId);

    if (channel.type === ChannelTypes.DM) {
      const recipient = this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channelId, userId);
      if (!recipient) throw new MissingAccessError();
      this.db.sqlite
        .query('UPDATE dm_recipients SET closed = 1 WHERE channel_id = ? AND user_id = ?')
        .run(channelId, userId);
      return;
    }

    if (channel.type === ChannelTypes.GROUP_DM) {
      this.removeGroupDmRecipient(userId, channelId, userId);
      return;
    }

    if (!channel.guild_id) {
      throw new MissingAccessError();
    }

    if (THREAD_CHANNEL_TYPES.has(channel.type)) {
      if (!channel.parent_id) throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL });
      const actor = this.buildThreadActor(channel.guild_id, channel.parent_id, userId);
      assertThreadAllowed(canDeleteThread(actor));
      const storageKeys = this.collectChannelAttachmentKeys([channel.id]);
      this.db.writeTransaction(() => {
        if (channel.starter_message_id) {
          this.db.sqlite
            .query('UPDATE messages SET flags = flags & ?, thread_id = NULL WHERE id = ?')
            .run(~ServerMessageFlags.HAS_THREAD, channel.starter_message_id);
        }
        this.db.sqlite.query('DELETE FROM channels WHERE id = ?').run(channel.id);
      });
      if (storageKeys.length > 0 && this.attachmentService) {
        await this.attachmentService.deleteAttachmentFiles(storageKeys);
      }
      this.auditLog.record({
        guild_id: channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.THREAD_DELETE,
        target_id: channel.id,
        target_type: 'thread',
        changes: computeAuditLogChanges({ name: channel.name, type: channel.type }, null),
        reason: auditLogReason ?? null,
      });
      this.bus?.emit('THREAD_DELETE', {
        id: channel.id,
        type: channel.type,
        guild_id: channel.guild_id,
        parent_id: channel.parent_id,
      });
      return;
    }

    assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_CHANNELS);
    const { deletedThreads, storageKeys } = this.db.writeTransaction(() => {
      const childThreads = THREAD_PARENT_CHANNEL_TYPES.has(channel.type)
        ? (this.db.sqlite
            .query(
              `SELECT id, type, guild_id, parent_id, starter_message_id
               FROM channels
               WHERE parent_id = ? AND type IN (?, ?, ?)`,
            )
            .all(
              channelId,
              ChannelTypes.ANNOUNCEMENT_THREAD,
              ChannelTypes.PUBLIC_THREAD,
              ChannelTypes.PRIVATE_THREAD,
            ) as Array<{
            id: string;
            type: number;
            guild_id: string;
            parent_id: string;
            starter_message_id: string | null;
          }>)
        : [];
      const keys = this.collectChannelAttachmentKeys([channelId, ...childThreads.map((t) => t.id)]);
      for (const thread of childThreads) {
        if (thread.starter_message_id) {
          this.db.sqlite
            .query('UPDATE messages SET flags = flags & ?, thread_id = NULL WHERE id = ?')
            .run(~ServerMessageFlags.HAS_THREAD, thread.starter_message_id);
        }
        this.db.sqlite.query('DELETE FROM channels WHERE id = ?').run(thread.id);
      }
      this.db.sqlite.query('DELETE FROM channels WHERE id = ?').run(channelId);
      return { deletedThreads: childThreads, storageKeys: keys };
    });

    if (storageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(storageKeys);
    }

    for (const thread of deletedThreads) {
      this.bus?.emit('THREAD_DELETE', {
        id: thread.id,
        type: thread.type,
        guild_id: thread.guild_id,
        parent_id: thread.parent_id,
      });
    }
    this.auditLog.record({
      guild_id: channel.guild_id,
      actor_id: userId,
      action_type: AuditLogActionType.CHANNEL_DELETE,
      target_id: channel.id,
      target_type: 'channel',
      options: { type: channel.type },
      changes: computeAuditLogChanges({ name: channel.name, type: channel.type }, null),
      reason: auditLogReason ?? null,
    });
    this.bus?.emit('CHANNEL_DELETE', {
      id: channel.id,
      type: channel.type,
      guild_id: channel.guild_id,
    });
  }

  setChannelPermissionOverwrite(
    userId: string,
    channelId: string,
    overwriteId: string,
    input: { type: number; allow?: string | number; deny?: string | number },
    auditLogReason?: string | null,
  ): void {
    const channel = this.getChannelOrThrow(channelId);
    if (!channel.guild_id || THREAD_CHANNEL_TYPES.has(channel.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const guild = this.getGuildOrThrow(channel.guild_id);
    const actorPerms = assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_ROLES);

    const existing = this.db.sqlite
      .query('SELECT allow, deny FROM channel_overwrites WHERE channel_id = ? AND target_id = ?')
      .get(channelId, overwriteId) as { allow: string; deny: string } | null;

    const allowBits = parsePermissionBits(input.allow);
    const denyBits = parsePermissionBits(input.deny);
    const prevAllow = parsePermissionBits(existing?.allow);
    const addedAllow = allowBits & ~prevAllow;

    if (
      guild.owner_id !== userId &&
      !hasPermission(actorPerms, PermissionBits.ADMINISTRATOR) &&
      (addedAllow & ~actorPerms) !== 0n
    ) {
      throw new MissingPermissionsError();
    }

    const overwriteType = overwriteId === channel.guild_id ? ChannelOverwriteTypes.ROLE : input.type;
    this.db.sqlite
      .query(
        'INSERT OR REPLACE INTO channel_overwrites (channel_id, target_id, type, allow, deny) VALUES (?, ?, ?, ?, ?)',
      )
      .run(channelId, overwriteId, overwriteType, allowBits.toString(), denyBits.toString());

    const changes = computeAuditLogChanges(
      existing ? { allow: existing.allow, deny: existing.deny } : null,
      { allow: allowBits.toString(), deny: denyBits.toString() },
    );
    this.auditLog.record({
      guild_id: channel.guild_id,
      actor_id: userId,
      action_type: existing
        ? AuditLogActionType.CHANNEL_OVERWRITE_UPDATE
        : AuditLogActionType.CHANNEL_OVERWRITE_CREATE,
      target_id: overwriteId,
      target_type: overwriteType === ChannelOverwriteTypes.MEMBER ? 'member' : 'role',
      options: { id: overwriteId, channel_id: channelId, type: overwriteType },
      changes: changes.length > 0 ? changes : null,
      reason: auditLogReason ?? null,
    });

    const updated = this.getChannelOrThrow(channelId);
    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
  }

  deleteChannelPermissionOverwrite(
    userId: string,
    channelId: string,
    overwriteId: string,
    auditLogReason?: string | null,
  ): void {
    const channel = this.getChannelOrThrow(channelId);
    if (!channel.guild_id || THREAD_CHANNEL_TYPES.has(channel.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    assertPermission(this.db, channel.guild_id, channel.id, userId, PermissionBits.MANAGE_ROLES);
    const existing = this.db.sqlite
      .query('SELECT type, allow, deny FROM channel_overwrites WHERE channel_id = ? AND target_id = ?')
      .get(channelId, overwriteId) as { type: number; allow: string; deny: string } | null;
    this.db.sqlite
      .query('DELETE FROM channel_overwrites WHERE channel_id = ? AND target_id = ?')
      .run(channelId, overwriteId);

    if (existing) {
      this.auditLog.record({
        guild_id: channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.CHANNEL_OVERWRITE_DELETE,
        target_id: overwriteId,
        target_type: existing.type === ChannelOverwriteTypes.MEMBER ? 'member' : 'role',
        options: { id: overwriteId, channel_id: channelId, type: existing.type },
        changes: computeAuditLogChanges({ allow: existing.allow, deny: existing.deny }, null),
        reason: auditLogReason ?? null,
      });
    }

    const updated = this.getChannelOrThrow(channelId);
    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
  }

  // ======================== FORUM TAGS ========================

  private getForumChannelOrThrow(channelId: string): ChannelRow {
    const channel = this.getChannelOrThrow(channelId);
    if (!channel.guild_id || !THREAD_ONLY_CHANNEL_TYPES.has(channel.type)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_CHANNEL_TYPE,
        message: 'Channel must be a forum or media channel',
      });
    }
    return channel;
  }

  createForumTag(
    userId: string,
    channelId: string,
    input: { name: string; moderated?: boolean; emoji_id?: string | null; emoji_name?: string | null },
  ): Record<string, unknown> {
    const updated = this.db.writeTransaction(() => {
      const channel = this.getForumChannelOrThrow(channelId);
      assertPermission(this.db, channel.guild_id!, channel.id, userId, PermissionBits.MANAGE_CHANNELS);

      const existing = safeJsonParse<ForumTag[]>(channel.available_tags_json, []);
      if (existing.length >= MAX_FORUM_TAGS) {
        throw new BadRequestError({ code: APIErrorCodes.MAX_FORUM_TAGS });
      }
      const nameTrimmed = input.name.trim();
      if (existing.some((t) => t.name.toLowerCase() === nameTrimmed.toLowerCase())) {
        throw new BadRequestError({ code: APIErrorCodes.FORUM_TAG_NAMES_MUST_BE_UNIQUE });
      }

      const nextTags: ForumTag[] = [
        ...existing,
        {
          id: this.snowflakes.generateString(),
          name: nameTrimmed,
          moderated: Boolean(input.moderated),
          emoji_id: input.emoji_id ?? null,
          emoji_name: input.emoji_name ?? null,
        },
      ];
      this.db.sqlite
        .query('UPDATE channels SET available_tags_json = ? WHERE id = ?')
        .run(JSON.stringify(nextTags), channelId);

      return this.getChannelOrThrow(channelId);
    });

    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
    return payload;
  }

  updateForumTag(
    userId: string,
    channelId: string,
    tagId: string,
    input: { name: string; moderated?: boolean; emoji_id?: string | null; emoji_name?: string | null },
  ): Record<string, unknown> {
    const updated = this.db.writeTransaction(() => {
      const channel = this.getForumChannelOrThrow(channelId);
      assertPermission(this.db, channel.guild_id!, channel.id, userId, PermissionBits.MANAGE_CHANNELS);

      const existing = safeJsonParse<ForumTag[]>(channel.available_tags_json, []);
      const index = existing.findIndex((t) => t.id === tagId);
      if (index === -1) {
        throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Unknown forum tag' });
      }
      const nameTrimmed = input.name.trim();
      if (existing.some((t) => t.id !== tagId && t.name.toLowerCase() === nameTrimmed.toLowerCase())) {
        throw new BadRequestError({ code: APIErrorCodes.FORUM_TAG_NAMES_MUST_BE_UNIQUE });
      }

      existing[index] = {
        id: tagId,
        name: nameTrimmed,
        moderated: Boolean(input.moderated),
        emoji_id: input.emoji_id ?? null,
        emoji_name: input.emoji_name ?? null,
      };
      this.db.sqlite
        .query('UPDATE channels SET available_tags_json = ? WHERE id = ?')
        .run(JSON.stringify(existing), channelId);

      return this.getChannelOrThrow(channelId);
    });

    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
    return payload;
  }

  deleteForumTag(userId: string, channelId: string, tagId: string): Record<string, unknown> {
    const updated = this.db.writeTransaction(() => {
      const channel = this.getForumChannelOrThrow(channelId);
      assertPermission(this.db, channel.guild_id!, channel.id, userId, PermissionBits.MANAGE_CHANNELS);

      const existing = safeJsonParse<ForumTag[]>(channel.available_tags_json, []);
      const next = existing.filter((t) => t.id !== tagId);
      if (next.length === existing.length) {
        throw new NotFoundError({ code: APIErrorCodes.NOT_FOUND, message: 'Unknown forum tag' });
      }
      this.db.sqlite
        .query('UPDATE channels SET available_tags_json = ? WHERE id = ?')
        .run(JSON.stringify(next), channelId);

      return this.getChannelOrThrow(channelId);
    });

    const payload = this.serializeChannel(updated, userId);
    this.emitChannelEvent('CHANNEL_UPDATE', payload);
    return payload;
  }

  private resolveAppliedTags(
    parent: ChannelRow,
    requestedIds: string[],
    previousIds: string[],
    moderator: boolean,
  ): string[] {
    const available = new Map(safeJsonParse<ForumTag[]>(parent.available_tags_json, []).map((t) => [t.id, t]));
    const stale = new Set(previousIds.filter((id) => !available.has(id)));
    const requested = [...new Set(requestedIds)].filter((id) => !stale.has(id));
    if (requested.length > MAX_APPLIED_TAGS) {
      throw new BadRequestError({
        code: APIErrorCodes.VALIDATION_ERROR,
        message: `At most ${MAX_APPLIED_TAGS} tags can be applied`,
      });
    }
    for (const id of requested) {
      if (!available.has(id)) {
        throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: `Unknown forum tag: ${id}` });
      }
    }
    const previous = new Set(previousIds.filter((id) => available.has(id)));
    if (!moderator) {
      const changed = [
        ...requested.filter((id) => !previous.has(id)),
        ...[...previous].filter((id) => !requested.includes(id)),
      ];
      if (changed.some((id) => available.get(id)?.moderated)) {
        throw new MissingPermissionsError('Cannot modify moderated forum tag');
      }
    }
    const requireTag = (parent.flags & ChannelFlags.REQUIRE_TAG) !== 0;
    if (requireTag && requested.length === 0) {
      throw new BadRequestError({
        code: APIErrorCodes.FORUM_TAG_REQUIRED,
        message: 'A tag is required to create a post in this forum',
      });
    }
    return requested;
  }

  // ======================== THREADS & FORUM POSTS ========================

  startThreadFromMessage(
    userId: string,
    channelId: string,
    messageId: string,
    input: { name: string; auto_archive_duration?: number; rate_limit_per_user?: number },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const parent = this.getChannelOrThrow(channelId);
    if (!parent.guild_id || !TEXT_THREAD_PARENT_CHANNEL_TYPES.has(parent.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const actor = this.buildThreadActor(parent.guild_id, parent.id, userId);
    assertThreadAllowed(canCreateThread(actor, 'from_message'));

    const source = this.db.sqlite
      .query('SELECT * FROM messages WHERE id = ? AND channel_id = ?')
      .get(messageId, channelId) as MessageRow | null;
    if (!source) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown message' });
    }
    if (source.type !== MessageTypes.DEFAULT && source.type !== MessageTypes.REPLY) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Cannot start thread from system message' });
    }
    const existingThread = this.db.sqlite.query('SELECT 1 FROM channels WHERE id = ?').get(messageId);
    if ((source.flags & ServerMessageFlags.HAS_THREAD) !== 0 || existingThread) {
      throw new ConflictError({
        code: APIErrorCodes.THREAD_ALREADY_CREATED_FOR_MESSAGE,
        message: 'A thread has already been started for this message',
      });
    }
    if (!isValidAutoArchiveDuration(input.auto_archive_duration)) {
      throw new BadRequestError({ code: APIErrorCodes.VALIDATION_ERROR, message: 'Invalid auto_archive_duration' });
    }

    const threadType = publicThreadTypeFor(parent.type);
    const nowIso = new Date().toISOString();
    const metadata: ThreadMetadata = {
      archived: false,
      auto_archive_duration: input.auto_archive_duration ?? DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
      archive_timestamp: nowIso,
      locked: false,
      create_timestamp: nowIso,
    };

    const memberIds = [userId];
    if (source.author_id && source.author_id !== userId) {
      const authorPerms = computeChannelPermissions(this.db, parent.guild_id, parent.id, source.author_id);
      if (hasPermission(authorPerms, PermissionBits.VIEW_CHANNEL)) {
        memberIds.push(source.author_id);
      }
    }

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO channels (
            id, type, guild_id, parent_id, owner_id, name, rate_limit_per_user, flags,
            thread_metadata_json, message_count, member_count, starter_message_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)`,
        )
        .run(
          messageId,
          threadType,
          parent.guild_id,
          parent.id,
          userId,
          input.name.trim(),
          input.rate_limit_per_user ?? parent.default_thread_rate_limit_per_user ?? 0,
          JSON.stringify(metadata),
          memberIds.length,
          messageId,
          nowIso,
        );

      const insertThreadMember = this.db.sqlite.query(
        'INSERT INTO thread_members (thread_id, user_id, flags, join_timestamp) VALUES (?, ?, ?, ?)',
      );
      for (const memberId of memberIds) {
        insertThreadMember.run(messageId, memberId, ThreadMemberFlags.ALL_MESSAGES, nowIso);
      }

      this.db.sqlite
        .query('UPDATE messages SET flags = flags | ?, thread_id = ? WHERE id = ?')
        .run(ServerMessageFlags.HAS_THREAD, messageId, messageId);
    });

    const threadRow = this.getChannelOrThrow(messageId);
    const eventPayload = this.serializeChannel(threadRow);
    this.auditLog.record({
      guild_id: parent.guild_id,
      actor_id: userId,
      action_type: AuditLogActionType.THREAD_CREATE,
      target_id: threadRow.id,
      target_type: 'thread',
      options: { channel_id: parent.id, type: threadRow.type },
      reason: auditLogReason ?? null,
    });
    this.emitThreadEvent('THREAD_CREATE', eventPayload, { newly_created: true });

    const updatedSource = this.db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow;
    this.bus?.emit('MESSAGE_UPDATE', {
      ...this.serializeMessage(updatedSource),
      thread: eventPayload,
    } as unknown as { id: string; channel_id: string; guild_id?: string | null; [key: string]: unknown });

    return this.serializeChannel(threadRow, userId);
  }

  /** Stores the thread of a forum or media post. Its first message has the ID of the thread. */
  private insertPost(
    parent: ChannelRow,
    post: {
      threadId: string;
      ownerId?: string;
      webhookOwnerId?: string;
      input: { name: string; auto_archive_duration?: number; rate_limit_per_user?: number };
      appliedTags: string[];
      nowIso: string;
    },
  ): void {
    const { threadId, input, nowIso } = post;
    const metadata: ThreadMetadata = {
      archived: false,
      auto_archive_duration: input.auto_archive_duration ?? DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
      archive_timestamp: nowIso,
      locked: false,
      create_timestamp: nowIso,
    };
    this.db.sqlite
      .query(
        `INSERT INTO channels (
          id, type, guild_id, parent_id, owner_id, webhook_owner_id, name, rate_limit_per_user, flags,
          last_message_id, thread_metadata_json, applied_tags_json,
          message_count, member_count, starter_message_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        threadId,
        ChannelTypes.PUBLIC_THREAD,
        parent.guild_id,
        parent.id,
        post.ownerId ?? null,
        post.webhookOwnerId ?? null,
        input.name.trim(),
        input.rate_limit_per_user ?? parent.default_thread_rate_limit_per_user ?? 0,
        threadId,
        JSON.stringify(metadata),
        JSON.stringify(post.appliedTags),
        post.ownerId ? 1 : 0,
        threadId,
        nowIso,
      );
  }

  /** Opens a forum or media post for a webhook. `saveStarter` stores the first message in the same transaction. */
  createWebhookPost(
    webhookId: string,
    channelId: string,
    input: { name: string; applied_tags?: string[] },
    saveStarter: (threadId: string) => void,
  ): string {
    const parent = this.getChannelOrThrow(channelId);
    const appliedTags = this.resolveAppliedTags(parent, input.applied_tags ?? [], [], false);
    const threadId = this.snowflakes.generateString();
    this.db.writeTransaction(() => {
      this.insertPost(parent, { threadId, webhookOwnerId: webhookId, input, appliedTags, nowIso: new Date().toISOString() });
      saveStarter(threadId);
    });
    this.emitThreadEvent('THREAD_CREATE', this.serializeChannel(this.getChannelOrThrow(threadId)), { newly_created: true });
    return threadId;
  }

  startThread(
    userId: string,
    channelId: string,
    input: {
      name: string;
      type?: number;
      auto_archive_duration?: number;
      rate_limit_per_user?: number;
      invitable?: boolean;
      applied_tags?: string[];
      message?: Pick<SendMessageInput, 'content' | 'embeds' | 'attachments' | 'allowed_mentions' | 'flags' | 'sticker_ids'>;
    },
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    const parent = this.getChannelOrThrow(channelId);
    if (!parent.guild_id || !THREAD_PARENT_CHANNEL_TYPES.has(parent.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    if (!isValidAutoArchiveDuration(input.auto_archive_duration)) {
      throw new BadRequestError({ code: APIErrorCodes.VALIDATION_ERROR, message: 'Invalid auto_archive_duration' });
    }

    const actor = this.buildThreadActor(parent.guild_id, parent.id, userId);

    // Forum / Media post creation
    if (THREAD_ONLY_CHANNEL_TYPES.has(parent.type)) {
      if (input.type !== undefined && input.type !== ChannelTypes.PUBLIC_THREAD) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
      }
      assertThreadAllowed(canCreateThread(actor, 'forum_post'));

      const may = (permission: bigint) => actor.isOwner || hasPermission(actor.permissions, permission);
      const content = sanitizeCustomEmojis(
        this.db,
        input.message?.content?.trim() ?? '',
        parent.guild_id,
        may(PermissionBits.USE_EXTERNAL_EMOJIS),
      );
      const embeds = toRichEmbeds(input.message?.embeds ?? []);
      const attachments = input.message?.attachments ?? [];
      const stickers = [...new Set(input.message?.sticker_ids ?? [])].map((id) => {
        const sticker = getStickerRow(this.db, id);
        if (!sticker) throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Unknown sticker' });
        if (sticker.guild_id !== parent.guild_id && !may(PermissionBits.USE_EXTERNAL_STICKERS)) {
          throw new MissingPermissionsError();
        }
        return { id, name: sticker.name, animated: Boolean(sticker.animated) };
      });
      if (
        (embeds.length > 0 && !may(PermissionBits.EMBED_LINKS)) ||
        (attachments.length > 0 && !may(PermissionBits.ATTACH_FILES))
      ) {
        throw new MissingPermissionsError();
      }
      const mentions = extractMentions(
        content,
        input.message?.allowed_mentions,
        may(PermissionBits.MENTION_EVERYONE),
        null,
      );
      if (!content && embeds.length === 0 && attachments.length === 0 && stickers.length === 0) {
        throw new BadRequestError({
          code: APIErrorCodes.CANNOT_SEND_EMPTY_MESSAGE,
          message: 'Forum post starter message cannot be empty',
        });
      }

      const appliedTags = this.resolveAppliedTags(
        parent,
        input.applied_tags ?? [],
        [],
        isThreadModerator(actor.permissions, actor),
      );

      const threadId = this.snowflakes.generateString();
      const nowIso = new Date().toISOString();

      this.db.writeTransaction(() => {
        this.insertPost(parent, { threadId, ownerId: userId, input, appliedTags, nowIso });

        this.db.sqlite
          .query('INSERT INTO thread_members (thread_id, user_id, flags, join_timestamp) VALUES (?, ?, ?, ?)')
          .run(threadId, userId, ThreadMemberFlags.ALL_MESSAGES, nowIso);

        this.db.sqlite
          .query(
            `INSERT INTO messages (
              id, channel_id, guild_id, author_id, type, content, flags, mention_everyone,
              mentions_json, mention_roles_json, embeds_json, stickers_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            threadId,
            threadId,
            parent.guild_id,
            userId,
            MessageTypes.DEFAULT,
            content,
            (input.message?.flags ?? 0) & SENDABLE_MESSAGE_FLAGS,
            mentions.mentionEveryone ? 1 : 0,
            JSON.stringify(mentions.userIds),
            JSON.stringify(mentions.roleIds),
            JSON.stringify(embeds),
            stickers.length > 0 ? JSON.stringify(stickers) : null,
            nowIso,
          );
        linkAttachments(this.db, attachments, {
          userId,
          uploadChannelId: parent.id,
          channelId: threadId,
          messageId: threadId,
        });
        assertEmbedFiles(this.db, threadId, embeds);
      });

      const threadRow = this.getChannelOrThrow(threadId);
      const messageRow = this.db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(threadId) as MessageRow;
      const threadEventPayload = this.serializeChannel(threadRow);
      const messagePayload = this.serializeMessage(messageRow);

      this.auditLog.record({
        guild_id: parent.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.THREAD_CREATE,
        target_id: threadId,
        target_type: 'thread',
        options: { channel_id: parent.id, type: threadRow.type },
        reason: auditLogReason ?? null,
      });
      this.emitThreadEvent('THREAD_CREATE', threadEventPayload, { newly_created: true });
      this.bus?.emit('MESSAGE_CREATE', messagePayload as unknown as { id: string; channel_id: string; guild_id: string | null; content: string; [key: string]: unknown });

      return { ...this.serializeChannel(threadRow, userId), message: messagePayload };
    }

    // Standalone text / announcement thread
    const resolvedType = resolveTextThreadType(parent.type, input.type ?? ChannelTypes.PUBLIC_THREAD);
    if (resolvedType === null) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const isPrivate = resolvedType === ChannelTypes.PRIVATE_THREAD;
    assertThreadAllowed(canCreateThread(actor, isPrivate ? 'private' : 'public'));

    const threadId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const metadata: ThreadMetadata = {
      archived: false,
      auto_archive_duration: input.auto_archive_duration ?? DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
      archive_timestamp: nowIso,
      locked: false,
      create_timestamp: nowIso,
      ...(isPrivate ? { invitable: input.invitable ?? true } : {}),
    };

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO channels (
            id, type, guild_id, parent_id, owner_id, name, rate_limit_per_user, flags,
            thread_metadata_json, message_count, member_count, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 1, ?)`,
        )
        .run(
          threadId,
          resolvedType,
          parent.guild_id,
          parent.id,
          userId,
          input.name.trim(),
          input.rate_limit_per_user ?? parent.default_thread_rate_limit_per_user ?? 0,
          JSON.stringify(metadata),
          nowIso,
        );

      this.db.sqlite
        .query('INSERT INTO thread_members (thread_id, user_id, flags, join_timestamp) VALUES (?, ?, ?, ?)')
        .run(threadId, userId, ThreadMemberFlags.ALL_MESSAGES, nowIso);
    });

    const threadRow = this.getChannelOrThrow(threadId);
    this.auditLog.record({
      guild_id: parent.guild_id,
      actor_id: userId,
      action_type: AuditLogActionType.THREAD_CREATE,
      target_id: threadId,
      target_type: 'thread',
      options: { channel_id: parent.id, type: threadRow.type },
      reason: auditLogReason ?? null,
    });
    this.emitThreadEvent('THREAD_CREATE', this.serializeChannel(threadRow), { newly_created: true });
    return this.serializeChannel(threadRow, userId);
  }

  private updateThread(
    userId: string,
    thread: ChannelRow,
    input: Record<string, unknown>,
    auditLogReason?: string | null,
  ): Record<string, unknown> {
    if (!thread.guild_id || !thread.parent_id) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL });
    }
    const parent = this.getChannelOrThrow(thread.parent_id);
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canViewThread(ctx));
    const currentMeta = this.serializeThreadMetadata(thread);

    const requestedFlags = typeof input.flags === 'number' ? input.flags : undefined;
    if (requestedFlags !== undefined && (requestedFlags & ~settableChannelFlags(thread.type, parent.type)) !== 0) {
      throw new BadRequestError({ code: APIErrorCodes.VALIDATION_ERROR, message: 'Invalid thread flags' });
    }
    if (input.applied_tags !== undefined && !THREAD_ONLY_CHANNEL_TYPES.has(parent.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    if (
      input.auto_archive_duration !== undefined &&
      !isValidAutoArchiveDuration(input.auto_archive_duration as number)
    ) {
      throw new BadRequestError({ code: APIErrorCodes.VALIDATION_ERROR, message: 'Invalid auto_archive_duration' });
    }

    const patch = {
      name: input.name !== undefined && input.name !== thread.name ? input.name : undefined,
      archived: typeof input.archived === 'boolean' ? input.archived : undefined,
      auto_archive_duration:
        input.auto_archive_duration !== undefined &&
        input.auto_archive_duration !== currentMeta.auto_archive_duration
          ? input.auto_archive_duration
          : undefined,
      locked: typeof input.locked === 'boolean' ? input.locked : undefined,
      invitable:
        thread.type === ChannelTypes.PRIVATE_THREAD &&
        input.invitable !== undefined &&
        input.invitable !== currentMeta.invitable
          ? input.invitable
          : undefined,
      rate_limit_per_user:
        input.rate_limit_per_user !== undefined &&
        input.rate_limit_per_user !== thread.rate_limit_per_user
          ? input.rate_limit_per_user
          : undefined,
      flags: requestedFlags,
      applied_tags: input.applied_tags,
    };

    assertThreadAllowed(threadPatchRequirement(patch, thread.flags, ctx));

    const nextFlags = requestedFlags !== undefined ? requestedFlags : thread.flags;
    const pinning = (nextFlags & ChannelFlags.PINNED) !== 0 && (thread.flags & ChannelFlags.PINNED) === 0;
    if (pinning) {
      const pinnedCount = (
        this.db.sqlite
          .query(
            `SELECT COUNT(*) AS count FROM channels
             WHERE parent_id = ? AND id != ? AND (flags & ?) != 0`,
          )
          .get(parent.id, thread.id, ChannelFlags.PINNED) as { count: number }
      ).count;
      if (pinnedCount >= MAX_PINNED_THREADS_PER_FORUM) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: `A forum can have at most ${MAX_PINNED_THREADS_PER_FORUM} pinned thread`,
        });
      }
    }

    let nextAppliedTagsJson = thread.applied_tags_json;
    if (Array.isArray(input.applied_tags)) {
      const previousTags = safeJsonParse<string[]>(thread.applied_tags_json, []);
      const resolved = this.resolveAppliedTags(
        parent,
        input.applied_tags.map(String),
        previousTags,
        isThreadModerator(ctx.permissions, ctx),
      );
      nextAppliedTagsJson = JSON.stringify(resolved);
    }

    const archivedChanged = patch.archived !== undefined && patch.archived !== currentMeta.archived;
    const durationChanged = patch.auto_archive_duration !== undefined;
    const nextMeta: ThreadMetadata = {
      ...currentMeta,
      archived: patch.archived !== undefined ? patch.archived : currentMeta.archived,
      auto_archive_duration:
        typeof patch.auto_archive_duration === 'number'
          ? patch.auto_archive_duration
          : currentMeta.auto_archive_duration,
      archive_timestamp: archivedChanged || durationChanged ? new Date().toISOString() : currentMeta.archive_timestamp,
      locked: patch.locked !== undefined ? patch.locked : currentMeta.locked,
      ...(thread.type === ChannelTypes.PRIVATE_THREAD
        ? {
            invitable:
              typeof patch.invitable === 'boolean' ? patch.invitable : (currentMeta.invitable ?? true),
          }
        : {}),
    };

    const nextName = typeof patch.name === 'string' ? patch.name.trim() : thread.name;
    const nextSlowmode =
      typeof input.rate_limit_per_user === 'number'
        ? input.rate_limit_per_user
        : input.rate_limit_per_user === null
          ? 0
          : thread.rate_limit_per_user;

    this.db.sqlite
      .query(
        `UPDATE channels
         SET name = ?, rate_limit_per_user = ?, flags = ?, thread_metadata_json = ?, applied_tags_json = ?
         WHERE id = ?`,
      )
      .run(nextName, nextSlowmode, nextFlags, JSON.stringify(nextMeta), nextAppliedTagsJson, thread.id);

    const updated = this.getChannelOrThrow(thread.id);
    const changes = computeAuditLogChanges(
      {
        name: thread.name,
        rate_limit_per_user: thread.rate_limit_per_user,
        archived: currentMeta.archived,
        locked: currentMeta.locked,
        auto_archive_duration: currentMeta.auto_archive_duration,
      },
      {
        name: updated.name,
        rate_limit_per_user: updated.rate_limit_per_user,
        archived: nextMeta.archived,
        locked: nextMeta.locked,
        auto_archive_duration: nextMeta.auto_archive_duration,
      },
    );
    if (changes.length > 0) {
      this.auditLog.record({
        guild_id: thread.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.THREAD_UPDATE,
        target_id: thread.id,
        target_type: 'thread',
        changes,
        reason: auditLogReason ?? null,
      });
    }
    this.emitThreadEvent('THREAD_UPDATE', this.serializeChannel(updated));
    return this.serializeChannel(updated, userId);
  }

  joinThread(userId: string, threadId: string): void {
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type) || !thread.guild_id) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canJoinThread(ctx));
    if (ctx.isMember) return;

    const nowIso = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('INSERT OR IGNORE INTO thread_members (thread_id, user_id, flags, join_timestamp) VALUES (?, ?, ?, ?)')
        .run(threadId, userId, ThreadMemberFlags.ALL_MESSAGES, nowIso);
      this.syncThreadMemberCount(threadId);
    });

    const memberRow = this.db.sqlite
      .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
      .get(threadId, userId) as ThreadMemberRow;
    const updatedThread = this.getChannelOrThrow(threadId);
    this.bus?.emit('THREAD_MEMBERS_UPDATE', {
      id: threadId,
      guild_id: thread.guild_id,
      member_count: Math.min(updatedThread.member_count, THREAD_MEMBER_COUNT_CAP),
      added_members: [this.serializeThreadMember(memberRow)],
    });
  }

  leaveThread(userId: string, threadId: string): void {
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type) || !thread.guild_id) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canLeaveThread(ctx));

    this.db.writeTransaction(() => {
      this.db.sqlite.query('DELETE FROM thread_members WHERE thread_id = ? AND user_id = ?').run(threadId, userId);
      this.syncThreadMemberCount(threadId);
    });

    const updatedThread = this.getChannelOrThrow(threadId);
    this.bus?.emit('THREAD_MEMBERS_UPDATE', {
      id: threadId,
      guild_id: thread.guild_id,
      member_count: Math.min(updatedThread.member_count, THREAD_MEMBER_COUNT_CAP),
      removed_member_ids: [userId],
    });
  }

  addThreadMember(userId: string, threadId: string, targetUserId: string): void {
    if (targetUserId === userId) {
      this.joinThread(userId, threadId);
      return;
    }
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type) || !thread.guild_id || !thread.parent_id) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    const targetActor = this.buildThreadActor(thread.guild_id, thread.parent_id, targetUserId);
    assertThreadAllowed(
      canAddThreadMember(ctx, {
        canViewParent: hasPermission(targetActor.permissions, PermissionBits.VIEW_CHANNEL),
        isModerator: isThreadModerator(targetActor.permissions, targetActor),
      }),
    );

    const existing = this.db.sqlite
      .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
      .get(threadId, targetUserId);
    if (existing) return;

    const nowIso = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('INSERT OR IGNORE INTO thread_members (thread_id, user_id, flags, join_timestamp) VALUES (?, ?, ?, ?)')
        .run(threadId, targetUserId, ThreadMemberFlags.ALL_MESSAGES, nowIso);
      this.syncThreadMemberCount(threadId);
    });

    const memberRow = this.db.sqlite
      .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
      .get(threadId, targetUserId) as ThreadMemberRow;
    const updatedThread = this.getChannelOrThrow(threadId);
    this.bus?.emit('THREAD_MEMBERS_UPDATE', {
      id: threadId,
      guild_id: thread.guild_id,
      member_count: Math.min(updatedThread.member_count, THREAD_MEMBER_COUNT_CAP),
      added_members: [this.serializeThreadMember(memberRow)],
    });
  }

  removeThreadMember(userId: string, threadId: string, targetUserId: string): void {
    if (targetUserId === userId) {
      this.leaveThread(userId, threadId);
      return;
    }
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type) || !thread.guild_id) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canRemoveThreadMember(ctx));

    const existing = this.db.sqlite
      .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
      .get(threadId, targetUserId);
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_THREAD_MEMBER });
    }

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('DELETE FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .run(threadId, targetUserId);
      this.syncThreadMemberCount(threadId);
    });

    const updatedThread = this.getChannelOrThrow(threadId);
    this.bus?.emit('THREAD_MEMBERS_UPDATE', {
      id: threadId,
      guild_id: thread.guild_id,
      member_count: Math.min(updatedThread.member_count, THREAD_MEMBER_COUNT_CAP),
      removed_member_ids: [targetUserId],
    });
  }

  listThreadMembers(userId: string, threadId: string): Array<Record<string, unknown>> {
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canViewThread(ctx));

    const rows = this.db.sqlite
      .query('SELECT * FROM thread_members WHERE thread_id = ? ORDER BY user_id ASC')
      .all(threadId) as ThreadMemberRow[];
    return rows.map((row) => this.serializeThreadMember(row));
  }

  getThreadMember(
    userId: string,
    threadId: string,
    targetUserId: string,
    options: { withMember?: boolean } = {},
  ): Record<string, unknown> {
    const thread = this.getChannelOrThrow(threadId);
    if (!THREAD_CHANNEL_TYPES.has(thread.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const ctx = this.buildThreadActorContext(thread, userId);
    assertThreadAllowed(canViewThread(ctx));

    const resolvedTarget = targetUserId === '@me' ? userId : targetUserId;
    const row = this.db.sqlite
      .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
      .get(threadId, resolvedTarget) as ThreadMemberRow | null;
    if (!row) {
      throw new NotFoundError({ message: 'Thread member not found' });
    }
    const base = this.serializeThreadMember(row);
    if (options.withMember && thread.guild_id) {
      const gm = this.db.sqlite
        .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
        .get(thread.guild_id, resolvedTarget) as GuildMemberRow | null;
      if (gm) {
        const userRow = this.getUserOrThrow(resolvedTarget);
        base.member = this.serializeMember(thread.guild_id, gm, userRow);
      }
    }
    return base;
  }

  private getSelfAssignableRoleSections(guildId: string): Array<Record<string, unknown>> {
    try {
      const row = this.db.sqlite
        .query('SELECT sections_json FROM guild_self_assignable_roles WHERE guild_id = ?')
        .get(guildId) as { sections_json: string } | null;
      if (!row) return [];
      const parsed = JSON.parse(row.sections_json);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  updateSelfAssignableRoles(
    userId: string,
    guildId: string,
    sections: Array<{
      id?: string;
      content: string;
      roles: Array<{ role_id: string; [key: string]: unknown }>;
      max_roles?: number | null;
      required_role_ids?: string[];
    }>,
  ): Array<Record<string, unknown>> {
    const ownerId = this.assertGuildMember(guildId, userId).owner_id;
    assertPermission(this.db, guildId, null, userId, PermissionBits.MANAGE_ROLES);

    // Listing a role lets every member claim it, so the actor must be able to assign it directly.
    const alreadyListed = new Set(
      this.getSelfAssignableRoleSections(guildId).flatMap((sec) =>
        Array.isArray(sec.roles) ? (sec.roles as Array<{ role_id?: string }>).map((r) => r.role_id) : [],
      ),
    );
    const actorTop = ownerId === userId ? Number.MAX_SAFE_INTEGER : this.getHighestRolePosition(guildId, userId);
    const roleById = new Map(
      (this.db.sqlite.query('SELECT * FROM roles WHERE guild_id = ?').all(guildId) as RoleRow[]).map((r) => [r.id, r]),
    );
    for (const sec of sections) {
      for (const { role_id: roleId } of sec.roles) {
        const role = roleById.get(roleId);
        if (!role || role.id === guildId) {
          throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_ROLE, message: 'Unknown role' });
        }
        if (role.position >= actorTop && !alreadyListed.has(roleId)) {
          throw new MissingPermissionsError('Cannot offer a role equal to or higher than your highest role');
        }
      }
    }

    const normalized = sections.map((sec) => ({
      id: sec.id?.trim() || this.snowflakes.generateString(),
      content: sec.content,
      roles: sec.roles,
      max_roles: sec.max_roles ?? null,
      required_role_ids: sec.required_role_ids ?? [],
    }));

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO guild_self_assignable_roles (guild_id, sections_json, updated_at)
           VALUES (?, ?, datetime('now'))
           ON CONFLICT(guild_id) DO UPDATE SET sections_json = excluded.sections_json, updated_at = excluded.updated_at`,
        )
        .run(guildId, JSON.stringify(normalized));
    });

    const guild = this.getGuildOrThrow(guildId);
    this.bus?.emit('GUILD_UPDATE', { id: guild.id, ...this.serializeGuild(guild, userId, { includeDetails: true }) });
    return normalized;
  }

  toggleSelfAssignableRole(userId: string, guildId: string, roleId: string, assign: boolean): void {
    this.assertGuildMember(guildId, userId);
    const sections = this.getSelfAssignableRoleSections(guildId) as Array<{
      id: string;
      roles?: Array<{ role_id?: string }>;
      max_roles?: number | null;
      required_role_ids?: string[];
    }>;

    const matchingSection = sections.find((sec) =>
      Array.isArray(sec.roles) && sec.roles.some((r) => r.role_id === roleId),
    );
    const roleExists =
      roleId !== guildId &&
      this.db.sqlite.query('SELECT 1 FROM roles WHERE id = ? AND guild_id = ?').get(roleId, guildId) !== null;
    if (!matchingSection || !roleExists) {
      throw new ForbiddenError({
        code: APIErrorCodes.MISSING_PERMISSIONS,
        message: 'Role is not self-assignable in this guild',
      });
    }

    const userRoleIds = new Set(
      (
        this.db.sqlite
          .query('SELECT role_id FROM member_roles WHERE guild_id = ? AND user_id = ?')
          .all(guildId, userId) as Array<{ role_id: string }>
      ).map((r) => r.role_id),
    );

    if (assign) {
      const reqRoles = matchingSection.required_role_ids ?? [];
      if (reqRoles.length > 0 && !reqRoles.some((reqId) => userRoleIds.has(reqId))) {
        throw new MissingPermissionsError('Missing required role to claim this self-assignable role');
      }
      if (typeof matchingSection.max_roles === 'number' && matchingSection.max_roles > 0 && !userRoleIds.has(roleId)) {
        const sectionRoleIds = new Set((matchingSection.roles ?? []).map((r) => r.role_id).filter(Boolean));
        let countInSection = 0;
        for (const rId of userRoleIds) {
          if (sectionRoleIds.has(rId)) countInSection += 1;
        }
        if (countInSection >= matchingSection.max_roles) {
          throw new BadRequestError({
            code: APIErrorCodes.BAD_REQUEST,
            message: 'Maximum self-assignable roles reached for this section',
          });
        }
      }
      this.db.sqlite
        .query('INSERT OR IGNORE INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)')
        .run(guildId, userId, roleId);
    } else {
      this.db.sqlite
        .query('DELETE FROM member_roles WHERE guild_id = ? AND user_id = ? AND role_id = ?')
        .run(guildId, userId, roleId);
    }

    const userRow = this.getUserOrThrow(userId);
    const updatedMember = this.db.sqlite
      .query('SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?')
      .get(guildId, userId) as GuildMemberRow | null;
    if (updatedMember) {
      const payload = this.serializeMember(guildId, updatedMember, userRow);
      this.bus?.emit('GUILD_MEMBER_UPDATE', { guild_id: guildId, ...payload } as {
        guild_id: string;
        user: Record<string, unknown>;
        [key: string]: unknown;
      });
    }
  }

  listGuildActiveThreads(userId: string, guildId: string): { threads: Array<Record<string, unknown>>; members: Array<Record<string, unknown>> } {
    this.assertGuildMember(guildId, userId);
    const rows = this.db.sqlite
      .query('SELECT * FROM channels WHERE guild_id = ? ORDER BY id DESC')
      .all(guildId) as ChannelRow[];

    const threads: Array<Record<string, unknown>> = [];
    const members: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      if (!THREAD_CHANNEL_TYPES.has(row.type)) continue;
      const meta = this.serializeThreadMetadata(row);
      if (meta.archived) continue;
      const ctx = this.buildThreadActorContext(row, userId);
      if (canViewThread(ctx) !== null) continue;
      threads.push(this.serializeChannel(row, userId));
      const tm = this.db.sqlite
        .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(row.id, userId) as ThreadMemberRow | null;
      if (tm) {
        members.push(this.serializeThreadMember(tm));
      }
    }

    return { threads, members };
  }

  listArchivedThreads(
    userId: string,
    channelId: string,
    options: { privateThreads: boolean; joinedOnly?: boolean; before?: string; limit?: number },
  ): { threads: Array<Record<string, unknown>>; members: Array<Record<string, unknown>>; has_more: boolean } {
    const parent = this.getChannelOrThrow(channelId);
    if (!parent.guild_id || !THREAD_PARENT_CHANNEL_TYPES.has(parent.type)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const actor = this.buildThreadActor(parent.guild_id, parent.id, userId);
    if (!actor.isOwner && !hasPermission(actor.permissions, PermissionBits.VIEW_CHANNEL)) {
      throw new MissingAccessError();
    }
    assertThreadAllowed(
      canListArchivedThreads(actor, { privateThreads: options.privateThreads && !options.joinedOnly }),
    );

    // The joined list pages by thread id, the other two by the time a thread was archived.
    const beforeId = options.joinedOnly && /^\d+$/.test(options.before ?? '') ? BigInt(options.before!) : null;
    const beforeTime = options.joinedOnly ? Number.NaN : Date.parse(options.before ?? '');
    const limit = Math.max(2, Math.min(100, options.limit ?? 50));
    const rows = this.db.sqlite
      .query('SELECT * FROM channels WHERE parent_id = ? ORDER BY id DESC')
      .all(channelId) as ChannelRow[];

    const matching: ChannelRow[] = [];
    for (const row of rows) {
      if (!THREAD_CHANNEL_TYPES.has(row.type)) continue;
      const isPrivate = row.type === ChannelTypes.PRIVATE_THREAD;
      if (options.privateThreads && !isPrivate) continue;
      if (!options.privateThreads && isPrivate) continue;
      const meta = this.serializeThreadMetadata(row);
      if (!meta.archived) continue;
      if (beforeId !== null && BigInt(row.id) >= beforeId) continue;
      if (Date.parse(meta.archive_timestamp) >= beforeTime) continue;
      if (options.joinedOnly) {
        const isMember = this.db.sqlite
          .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
          .get(row.id, userId);
        if (!isMember) continue;
      }
      matching.push(row);
    }

    if (!options.joinedOnly) {
      const archivedAt = new Map(
        matching.map((row) => [row.id, Date.parse(this.serializeThreadMetadata(row).archive_timestamp)]),
      );
      matching.sort((a, b) => archivedAt.get(b.id)! - archivedAt.get(a.id)!);
    }
    const sliced = matching.slice(0, limit);
    const members: Array<Record<string, unknown>> = [];
    for (const row of sliced) {
      const tm = this.db.sqlite
        .query('SELECT * FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(row.id, userId) as ThreadMemberRow | null;
      if (tm) members.push(this.serializeThreadMember(tm));
    }

    return {
      threads: sliced.map((row) => this.serializeChannel(row, userId)),
      members,
      has_more: matching.length > limit,
    };
  }

  // ======================== DMs & GROUP DMs ========================

  listPrivateChannels(userId: string): Array<Record<string, unknown>> {
    const rows = this.db.sqlite
      .query(
        `SELECT c.*
         FROM channels c
         JOIN dm_recipients dr ON dr.channel_id = c.id
         WHERE dr.user_id = ? AND dr.closed = 0 AND c.type IN (?, ?)
         ORDER BY COALESCE(c.last_message_id, c.id) DESC`,
      )
      .all(userId, ChannelTypes.DM, ChannelTypes.GROUP_DM) as ChannelRow[];
    return rows.map((row) => this.serializeChannel(row, userId));
  }

  createPrivateChannel(
    userId: string,
    input: { recipient_id?: string; recipients?: string[] },
  ): Record<string, unknown> {
    this.getUserOrThrow(userId);

    if (input.recipient_id !== undefined) {
      const recipientId = input.recipient_id;
      if (recipientId === userId) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'Cannot open a direct message channel with yourself',
        });
      }
      this.getUserOrThrow(recipientId);

      const { channel, createdNew } = this.db.writeTransaction(() => {
        const existing = this.db.sqlite
          .query(
            `SELECT c.*
             FROM channels c
             JOIN dm_recipients r1 ON r1.channel_id = c.id AND r1.user_id = ?
             JOIN dm_recipients r2 ON r2.channel_id = c.id AND r2.user_id = ?
             WHERE c.type = ?
             LIMIT 1`,
          )
          .get(userId, recipientId, ChannelTypes.DM) as ChannelRow | null;

        if (existing) {
          this.db.sqlite
            .query('UPDATE dm_recipients SET closed = 0 WHERE channel_id = ? AND user_id = ?')
            .run(existing.id, userId);
          return { channel: existing, createdNew: false };
        }

        assertCanDirectMessage(this.db, userId, recipientId);
        const channelId = this.snowflakes.generateString();
        const nowIso = new Date().toISOString();
        this.db.sqlite
          .query('INSERT INTO channels (id, type, created_at) VALUES (?, ?, ?)')
          .run(channelId, ChannelTypes.DM, nowIso);
        this.db.sqlite
          .query('INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)')
          .run(channelId, userId, nowIso);
        this.db.sqlite
          .query('INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)')
          .run(channelId, recipientId, nowIso);
        return { channel: this.getChannelOrThrow(channelId), createdNew: true };
      });

      if (createdNew) {
        this.emitChannelEvent('CHANNEL_CREATE', this.serializeChannel(channel));
      }
      return this.serializeChannel(channel, userId);
    }

    if (input.recipients !== undefined) {
      const otherIds = [...new Set(input.recipients)].filter((id) => id !== userId);
      if (otherIds.length === 0) {
        throw new BadRequestError({
          code: APIErrorCodes.BAD_REQUEST,
          message: 'At least one other recipient is required for a group DM',
        });
      }
      if (otherIds.length > MAX_GROUP_DM_OTHER_RECIPIENTS) {
        throw new BadRequestError({
          code: APIErrorCodes.MAX_GROUP_DM_RECIPIENTS,
          message: `Group DM supports at most ${MAX_GROUP_DM_OTHER_RECIPIENTS + 1} recipients`,
        });
      }
      for (const id of otherIds) {
        this.getUserOrThrow(id);
        assertCanDirectMessage(this.db, userId, id);
      }
      this.assertNoBots([userId, ...otherIds]);

      const channelId = this.snowflakes.generateString();
      const nowIso = new Date().toISOString();
      this.db.writeTransaction(() => {
        this.db.sqlite
          .query('INSERT INTO channels (id, type, owner_id, created_at) VALUES (?, ?, ?, ?)')
          .run(channelId, ChannelTypes.GROUP_DM, userId, nowIso);
        const insertRecipient = this.db.sqlite.query(
          'INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)',
        );
        insertRecipient.run(channelId, userId, nowIso);
        for (const id of otherIds) {
          insertRecipient.run(channelId, id, nowIso);
        }
      });

      const created = this.getChannelOrThrow(channelId);
      this.emitChannelEvent('CHANNEL_CREATE', this.serializeChannel(created));
      return this.serializeChannel(created, userId);
    }

    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Either recipient_id or recipients must be provided',
    });
  }

  private assertNoBots(userIds: string[]): void {
    if (userIds.some((id) => this.getUserOrThrow(id).is_bot)) {
      throw new BadRequestError({ code: APIErrorCodes.BAD_REQUEST, message: 'Bots cannot take part in group direct messages' });
    }
  }

  addGroupDmRecipient(userId: string, channelId: string, recipientId: string): void {
    this.getUserOrThrow(recipientId);
    assertCanDirectMessage(this.db, userId, recipientId);
    this.assertNoBots([recipientId]);

    const added = this.db.writeTransaction(() => {
      const channel = this.getChannelOrThrow(channelId);
      if (channel.type !== ChannelTypes.GROUP_DM) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
      }
      const isCallerRecipient = this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channelId, userId);
      if (!isCallerRecipient) {
        throw new MissingAccessError();
      }

      const existing = this.db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channelId, recipientId);
      if (existing) return null;

      const count = (
        this.db.sqlite
          .query('SELECT COUNT(*) AS count FROM dm_recipients WHERE channel_id = ?')
          .get(channelId) as { count: number }
      ).count;
      if (count >= MAX_GROUP_DM_OTHER_RECIPIENTS + 1) {
        throw new BadRequestError({ code: APIErrorCodes.MAX_GROUP_DM_RECIPIENTS });
      }

      this.db.sqlite
        .query('INSERT INTO dm_recipients (channel_id, user_id, closed, joined_at) VALUES (?, ?, 0, ?)')
        .run(channelId, recipientId, new Date().toISOString());
      return this.getChannelOrThrow(channelId);
    });

    if (added) {
      const recipientUser = this.getUserOrThrow(recipientId);
      this.emitChannelEvent('CHANNEL_UPDATE', this.serializeChannel(added));
      this.bus?.emit('CHANNEL_RECIPIENT_ADD', {
        channel_id: channelId,
        user: { ...this.toPartialUser(recipientUser) },
      });
    }
  }

  removeGroupDmRecipient(userId: string, channelId: string, recipientId: string): void {
    const channel = this.getChannelOrThrow(channelId);
    if (channel.type !== ChannelTypes.GROUP_DM) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_CHANNEL_TYPE });
    }
    const isCallerRecipient = this.db.sqlite
      .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
      .get(channelId, userId);
    if (!isCallerRecipient) {
      throw new MissingAccessError();
    }
    if (recipientId !== userId && channel.owner_id !== userId) {
      throw new MissingPermissionsError('Only the group DM owner can remove other recipients');
    }

    const existing = this.db.sqlite
      .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
      .get(channelId, recipientId);
    if (!existing) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_USER });
    }

    const storageKeys = this.collectChannelAttachmentKeys([channelId]);
    this.db.writeTransaction(() => {
      this.db.sqlite
        .query('DELETE FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .run(channelId, recipientId);
      const remaining = this.db.sqlite
        .query('SELECT user_id FROM dm_recipients WHERE channel_id = ? ORDER BY rowid ASC')
        .all(channelId) as Array<{ user_id: string }>;
      if (remaining.length === 0) {
        this.db.sqlite.query('DELETE FROM channels WHERE id = ?').run(channelId);
      } else if (channel.owner_id === recipientId) {
        this.db.sqlite
          .query('UPDATE channels SET owner_id = ? WHERE id = ?')
          .run(remaining[0]!.user_id, channelId);
      }
    });

    const stillExists = this.db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(channelId) as ChannelRow | null;
    const removedUser = this.db.sqlite
      .query('SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id = ?')
      .get(recipientId) as UserRow | null;
    if (removedUser) {
      this.bus?.emit('CHANNEL_RECIPIENT_REMOVE', {
        channel_id: channelId,
        user: { ...this.toPartialUser(removedUser) },
      });
    }
    if (stillExists) {
      this.emitChannelEvent('CHANNEL_UPDATE', this.serializeChannel(stillExists));
    } else {
      this.bus?.emit('CHANNEL_DELETE', { id: channelId, type: ChannelTypes.GROUP_DM, guild_id: null });
      if (storageKeys.length > 0) void this.attachmentService?.deleteAttachmentFiles(storageKeys).catch(() => undefined);
    }
  }
}
