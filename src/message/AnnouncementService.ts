// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomBytes } from 'node:crypto';
import {
  APIErrorCodes,
  AuditLogActionType,
  ChannelTypes,
  MessageFlags,
  MessageTypes,
  PermissionBits,
  SENDABLE_MESSAGE_FLAGS,
} from '../core/Constants';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, RateLimitError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import { hasPermission } from '../permissions/Permissions';
import type { AssetService } from '../media/AssetService';
import type { AttachmentService } from '../media/AttachmentService';
import type { AuditLogService } from '../moderation/AuditLogService';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';
import {
  type MessageRow,
  type MessageService,
  resolveChannelAccess,
  type SerializedMessage,
  serializeMessageRows,
} from './MessageService';

const FOLLOWER_WEBHOOK_TYPE = 2;
const MAX_WEBHOOKS_PER_CHANNEL = 15;
const PUBLISH_LIMIT = 10;
const PUBLISH_WINDOW_MS = 3_600_000;
const SOURCE_DELETED_CONTENT = '[Original message deleted]';
const COPIED_ATTACHMENT_COLUMNS =
  'uploader_id, filename, content_type, size, storage_key, sha256, width, height, description, flags, status';

interface FollowerWebhook {
  id: string;
  guild_id: string;
  channel_id: string;
  creator_id: string | null;
  name: string;
}

export interface AnnouncementServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  messageService: MessageService;
  attachmentService: AttachmentService;
  assetService: AssetService;
  auditLogService: AuditLogService;
  bus?: EventBus;
}

/** Announcement channels: following them, publishing messages, and keeping published copies in step. */
export class AnnouncementService {
  constructor(private readonly deps: AnnouncementServiceDeps) {
    const { bus } = deps;
    bus?.on('MESSAGE_UPDATE', (payload) => this.syncCopies(payload.id));
    bus?.on('MESSAGE_DELETE', (payload) => this.markSourceDeleted([payload.id]));
    bus?.on('MESSAGE_DELETE_BULK', (payload) => this.markSourceDeleted(payload.ids));
    // Deleting a channel or guild takes its messages along without an event for each of them.
    bus?.on('CHANNEL_DELETE', () => this.markOrphans());
    bus?.on('GUILD_DELETE', () => this.markOrphans());
    void this.markOrphans();
  }

  /** Makes `targetChannelId` receive everything published in `sourceChannelId`. */
  async follow(userId: string, sourceChannelId: string, targetChannelId: string, reason?: string | null) {
    const { db, snowflakes, bus, assetService, auditLogService } = this.deps;
    const source = this.requireAnnouncementChannel(userId, sourceChannelId);
    const target = resolveChannelAccess(db, targetChannelId, userId);
    if (!target.channel.guild_id || target.channel.type !== ChannelTypes.GUILD_TEXT) {
      throw new BadRequestError({ code: 'INVALID_FOLLOW_TARGET_CHANNEL', message: 'Only text channels can follow announcements' });
    }
    if (!target.isOwner && !hasPermission(target.permissions, PermissionBits.MANAGE_WEBHOOKS)) {
      throw new ForbiddenError({ code: APIErrorCodes.MISSING_PERMISSIONS, message: 'Missing permissions' });
    }
    if (source.channel.nsfw && !target.channel.nsfw) {
      throw new BadRequestError({ code: 'FOLLOW_TARGET_NOT_AGE_RESTRICTED', message: 'The following channel must be age-restricted too' });
    }
    const existing = db.sqlite
      .query('SELECT COUNT(*) AS total, SUM(source_channel_id = ?) AS same FROM webhooks WHERE channel_id = ?')
      .get(sourceChannelId, targetChannelId) as { total: number; same: number | null };
    if (existing.same) throw new ConflictError({ code: 'CHANNEL_ALREADY_FOLLOWED', message: 'This channel is already followed' });
    if (existing.total >= MAX_WEBHOOKS_PER_CHANNEL) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_REQUEST, message: 'This channel has too many webhooks' });
    }

    const guild = db.sqlite.query('SELECT name, icon_hash FROM guilds WHERE id = ?').get(source.channel.guild_id) as {
      name: string;
      icon_hash: string | null;
    };
    const webhookId = snowflakes.generateString();
    const name = `${guild.name} #${source.channel.name ?? ''}`.slice(0, 80);
    const iconKey = guild.icon_hash?.replace(/^a_/, '');
    if (iconKey) await assetService.copy(`icons/${source.channel.guild_id}/${iconKey}`, `avatars/${webhookId}/${iconKey}`);
    db.sqlite
      .query(
        `INSERT INTO webhooks (id, guild_id, channel_id, creator_id, name, avatar_hash, token, type, source_channel_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        webhookId,
        target.channel.guild_id,
        targetChannelId,
        userId,
        name,
        guild.icon_hash,
        randomBytes(32).toString('hex'),
        FOLLOWER_WEBHOOK_TYPE,
        sourceChannelId,
      );
    auditLogService.record({
      guild_id: target.channel.guild_id,
      actor_id: userId,
      action_type: AuditLogActionType.WEBHOOK_CREATE,
      target_id: webhookId,
      target_type: 'webhook',
      options: { channel_id: targetChannelId, name, type: FOLLOWER_WEBHOOK_TYPE },
      reason: reason ?? null,
    });
    bus?.emit('WEBHOOKS_UPDATE', { guild_id: target.channel.guild_id, channel_id: targetChannelId });

    this.insertMessage({
      channelId: targetChannelId,
      guildId: target.channel.guild_id,
      authorId: userId,
      type: MessageTypes.CHANNEL_FOLLOW_ADD,
      content: name,
      reference: { channel_id: sourceChannelId, guild_id: source.channel.guild_id, message_id: null, type: 0 },
    });
    return { channel_id: sourceChannelId, webhook_id: webhookId };
  }

  followerStats(userId: string, channelId: string) {
    this.requireAnnouncementChannel(userId, channelId);
    return this.deps.db.sqlite
      .query('SELECT COUNT(*) AS channel_count, COUNT(DISTINCT guild_id) AS guild_count FROM webhooks WHERE source_channel_id = ?')
      .get(channelId) as { channel_count: number; guild_count: number };
  }

  /** Publishes a message to every following channel. */
  publish(userId: string, channelId: string, messageId: string): SerializedMessage {
    const { db, store, bus, messageService } = this.deps;
    const access = this.requireAnnouncementChannel(userId, channelId);
    const row = this.getMessage(channelId, messageId);
    if (!access.isOwner) {
      const needed = row.author_id === userId ? PermissionBits.SEND_MESSAGES : PermissionBits.MANAGE_MESSAGES;
      if (access.timedOut || !hasPermission(access.permissions, PermissionBits.SEND_MESSAGES) || !hasPermission(access.permissions, needed)) {
        throw new ForbiddenError({ code: APIErrorCodes.MISSING_PERMISSIONS, message: 'Missing permissions' });
      }
    }
    if (row.type !== MessageTypes.DEFAULT || row.poll_json || (row.flags & MessageFlags.IS_CROSSPOST) !== 0) {
      throw new BadRequestError({ code: 'MESSAGE_NOT_CROSSPOSTABLE', message: 'This message cannot be published' });
    }
    if ((row.flags & MessageFlags.CROSSPOSTED) !== 0) {
      throw new BadRequestError({ code: 'MESSAGE_ALREADY_CROSSPOSTED', message: 'This message is already published' });
    }
    const limit = store.consumeRateLimit(`crosspost:${channelId}`, PUBLISH_LIMIT, PUBLISH_WINDOW_MS);
    if (!limit.allowed) {
      throw new RateLimitError({
        code: 'MESSAGE_CROSSPOST_RATE_LIMITED',
        message: 'Too many messages were published in this channel',
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }

    db.sqlite.query('UPDATE messages SET flags = flags | ? WHERE id = ?').run(MessageFlags.CROSSPOSTED, messageId);
    const followers = db.sqlite
      .query('SELECT id, guild_id, channel_id, creator_id, name FROM webhooks WHERE source_channel_id = ? AND type = ?')
      .all(channelId, FOLLOWER_WEBHOOK_TYPE) as FollowerWebhook[];
    for (const webhook of followers) {
      if (this.isStillAllowed(webhook, channelId)) this.deliver(row, webhook);
    }

    const published = messageService.getMessage(userId, channelId, messageId);
    bus?.emit('MESSAGE_UPDATE', { ...published, guild_id: row.guild_id } as never);
    return published;
  }

  /** Describes the guild a published copy came from. */
  describeSource(userId: string, channelId: string, messageId: string) {
    const { db, messageService } = this.deps;
    const message = messageService.getMessage(userId, channelId, messageId);
    const guildId = (message.message_reference as { guild_id?: string | null } | undefined)?.guild_id;
    const guild = (message.flags & MessageFlags.IS_CROSSPOST) !== 0 && guildId
      ? (db.sqlite
          .query(
            `SELECT g.id, g.name, g.icon_hash, g.banner_hash, d.description, d.listed,
                    (SELECT COUNT(*) FROM guild_members m WHERE m.guild_id = g.id) AS members
             FROM guilds g LEFT JOIN guild_discovery d ON d.guild_id = g.id WHERE g.id = ?`,
          )
          .get(guildId) as Record<string, any> | null)
      : null;
    if (!guild) throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown message' });
    const listed = Boolean(guild.listed);
    return {
      guild: {
        id: guild.id as string,
        name: guild.name as string,
        icon: guild.icon_hash as string | null,
        banner: guild.banner_hash as string | null,
        description: listed ? ((guild.description as string | null) ?? null) : null,
        features: [],
        badge_ids: [],
        approximate_member_count: guild.members as number,
        approximate_presence_count: null,
        discoverable: listed,
      },
    };
  }

  private requireAnnouncementChannel(userId: string, channelId: string) {
    const access = resolveChannelAccess(this.deps.db, channelId, userId);
    if (access.channel.type !== ChannelTypes.GUILD_ANNOUNCEMENT) {
      throw new BadRequestError({ code: APIErrorCodes.ANNOUNCEMENT_CHANNEL_REQUIRED, message: 'This is not an announcement channel' });
    }
    return access;
  }

  private getMessage(channelId: string, messageId: string): MessageRow {
    const row = this.deps.db.sqlite
      .query('SELECT * FROM messages WHERE channel_id = ? AND id = ?')
      .get(channelId, messageId) as MessageRow | null;
    if (!row) throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown message' });
    return row;
  }

  /** The member who set up the follow must still see the source, otherwise a private channel would leak. */
  private isStillAllowed(webhook: FollowerWebhook, sourceChannelId: string): boolean {
    if (!webhook.creator_id) return false;
    try {
      const source = resolveChannelAccess(this.deps.db, sourceChannelId, webhook.creator_id);
      const target = this.deps.db.sqlite.query('SELECT type, nsfw FROM channels WHERE id = ?').get(webhook.channel_id) as {
        type: number;
        nsfw: number;
      };
      return target.type === ChannelTypes.GUILD_TEXT && (!source.channel.nsfw || Boolean(target.nsfw));
    } catch {
      return false;
    }
  }

  private deliver(source: MessageRow, webhook: FollowerWebhook): void {
    this.insertMessage({
      channelId: webhook.channel_id,
      guildId: webhook.guild_id,
      webhook,
      type: MessageTypes.DEFAULT,
      content: source.content,
      flags: (source.flags & SENDABLE_MESSAGE_FLAGS) | MessageFlags.IS_CROSSPOST,
      source,
      reference: { channel_id: source.channel_id, guild_id: source.guild_id, message_id: source.id, type: 0 },
    });
  }

  private insertMessage(input: {
    channelId: string;
    guildId: string;
    authorId?: string;
    webhook?: FollowerWebhook;
    type: number;
    content: string;
    flags?: number;
    source?: MessageRow;
    reference: { channel_id: string; guild_id: string | null; message_id: string | null; type: number };
  }): void {
    const { db, snowflakes } = this.deps;
    const id = snowflakes.generateString();
    const { source } = input;
    db.writeTransaction(() => {
      db.sqlite
        .query(
          `INSERT INTO messages (id, channel_id, guild_id, author_id, webhook_id, webhook_username, type, content, flags,
             embeds_json, stickers_json, message_reference_json, crosspost_source_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.channelId,
          input.guildId,
          input.authorId ?? null,
          input.webhook?.id ?? null,
          input.webhook?.name ?? null,
          input.type,
          input.content,
          input.flags ?? 0,
          source?.embeds_json ?? '[]',
          source?.stickers_json ?? null,
          JSON.stringify(input.reference),
          source?.id ?? null,
          new Date().toISOString(),
        );
      if (source) this.copyAttachments(source.id, id, input.channelId);
      db.sqlite.query('UPDATE channels SET last_message_id = ?, message_count = message_count + 1 WHERE id = ?').run(id, input.channelId);
    });
    this.announce('MESSAGE_CREATE', id);
  }

  /** Copies share the stored file; it is deleted together with the last message that uses it. */
  private copyAttachments(sourceId: string, copyId: string, channelId: string): void {
    const { db, snowflakes } = this.deps;
    const rows = db.sqlite.query('SELECT id FROM attachments WHERE message_id = ? ORDER BY id').all(sourceId) as Array<{ id: string }>;
    for (const { id } of rows) {
      db.sqlite
        .query(
          `INSERT INTO attachments (id, message_id, channel_id, ${COPIED_ATTACHMENT_COLUMNS})
           SELECT ?, ?, ?, ${COPIED_ATTACHMENT_COLUMNS} FROM attachments WHERE id = ?`,
        )
        .run(snowflakes.generateString(), copyId, channelId, id);
    }
  }

  private announce(type: 'MESSAGE_CREATE' | 'MESSAGE_UPDATE', messageId: string): void {
    const { db, bus, attachmentService } = this.deps;
    const row = db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow;
    const [message] = serializeMessageRows(db, [row], {
      formatAttachmentUrl: (attachment) => attachmentService.formatAttachmentUrl(attachment),
    });
    bus?.emit(type, { ...message, guild_id: row.guild_id } as never);
  }

  private listCopies(sourceId: string): MessageRow[] {
    return this.deps.db.sqlite.query('SELECT * FROM messages WHERE crosspost_source_id = ?').all(sourceId) as MessageRow[];
  }

  private async syncCopies(sourceId: string): Promise<void> {
    const { db, attachmentService } = this.deps;
    const replacedKeys = new Set<string>();
    const source = db.sqlite.query('SELECT * FROM messages WHERE id = ?').get(sourceId) as MessageRow | null;
    if (!source || (source.flags & MessageFlags.CROSSPOSTED) === 0) return;
    const attachmentKeys = (messageId: string) =>
      db.sqlite.query('SELECT storage_key, description, flags FROM attachments WHERE message_id = ? ORDER BY id').all(messageId);
    const wantedAttachments = JSON.stringify(attachmentKeys(sourceId));

    for (const copy of this.listCopies(sourceId)) {
      const flags = (copy.flags & ~SENDABLE_MESSAGE_FLAGS) | (source.flags & SENDABLE_MESSAGE_FLAGS);
      const sameAttachments = JSON.stringify(attachmentKeys(copy.id)) === wantedAttachments;
      if (
        sameAttachments &&
        copy.content === source.content &&
        copy.embeds_json === source.embeds_json &&
        copy.flags === flags
      ) {
        continue;
      }
      const webhook = db.sqlite
        .query('SELECT id, guild_id, channel_id, creator_id, name FROM webhooks WHERE id = ?')
        .get(copy.webhook_id) as FollowerWebhook | null;
      if (webhook && !this.isStillAllowed(webhook, source.channel_id)) continue;
      if (!sameAttachments) for (const key of this.storageKeys(copy.id)) replacedKeys.add(key);
      db.writeTransaction(() => {
        db.sqlite
          .query('UPDATE messages SET content = ?, embeds_json = ?, flags = ?, edited_timestamp = ? WHERE id = ?')
          .run(source.content, source.embeds_json, flags, source.edited_timestamp, copy.id);
        if (!sameAttachments) {
          db.sqlite.query('DELETE FROM attachments WHERE message_id = ?').run(copy.id);
          this.copyAttachments(sourceId, copy.id, copy.channel_id);
        }
      });
      this.announce('MESSAGE_UPDATE', copy.id);
    }
    if (replacedKeys.size > 0) await attachmentService.deleteAttachmentFiles([...replacedKeys]);
  }

  private storageKeys(messageId: string): string[] {
    const rows = this.deps.db.sqlite.query('SELECT storage_key FROM attachments WHERE message_id = ?').all(messageId);
    return (rows as Array<{ storage_key: string }>).map((row) => row.storage_key);
  }

  private markSourceDeleted(sourceIds: string[]): Promise<void> {
    return this.withdraw(sourceIds.flatMap((id) => this.listCopies(id)));
  }

  /** Withdraws copies whose source no longer exists. */
  private markOrphans(): Promise<void> {
    return this.withdraw(
      this.deps.db.sqlite
        .query(
          `SELECT * FROM messages copy WHERE crosspost_source_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM messages source WHERE source.id = copy.crosspost_source_id)`,
        )
        .all() as MessageRow[],
    );
  }

  private async withdraw(copies: MessageRow[]): Promise<void> {
    const { db, attachmentService } = this.deps;
    const unusedKeys: string[] = [];
    for (const copy of copies) {
      unusedKeys.push(...this.storageKeys(copy.id));
      db.writeTransaction(() => {
        db.sqlite.query('DELETE FROM attachments WHERE message_id = ?').run(copy.id);
        db.sqlite
          .query(
            `UPDATE messages SET content = ?, embeds_json = '[]', stickers_json = NULL, flags = flags | ?, crosspost_source_id = NULL
             WHERE id = ?`,
          )
          .run(SOURCE_DELETED_CONTENT, MessageFlags.SOURCE_MESSAGE_DELETED, copy.id);
      });
      this.announce('MESSAGE_UPDATE', copy.id);
    }
    if (unusedKeys.length > 0) await attachmentService.deleteAttachmentFiles([...new Set(unusedKeys)]);
  }
}
