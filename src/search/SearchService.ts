// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  APIErrorCodes,
  ChannelTypes,
  DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
  PermissionBits,
  THREAD_CHANNEL_TYPES,
} from '../core/Constants';
import { MissingAccessError, NotFoundError, ValidationError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';
import type { AttachmentService } from '../media/AttachmentService';
import {
  type ChannelRow,
  isPrivateChannelType,
  isTextCapableChannelType,
  type MessageRow,
  resolveChannelAccess,
  safeJsonParse,
  type SerializedMessage,
  serializeMessageRows,
  toIsoTimestamp,
} from '../message/MessageService';
import { computeChannelPermissions, hasPermission } from '../permissions/Permissions';

export interface SearchServiceDeps {
  db: AppDatabase;
  attachmentService?: AttachmentService;
}

export type SearchScope =
  | 'current'
  | 'open_dms'
  | 'all_dms'
  | 'all_guilds'
  | 'all'
  | 'open_dms_and_all_guilds';

export interface SearchQuery {
  userId: string;
  content?: string;
  contents?: string[];
  exact_phrases?: string[];
  context_guild_id?: string;
  context_channel_id?: string;
  channel_id?: string[];
  channel_ids?: string[];
  exclude_channel_id?: string[];
  author_id?: string[];
  exclude_author_id?: string[];
  mentions?: string[];
  exclude_mentions?: string[];
  mention_everyone?: boolean;
  pinned?: boolean;
  min_id?: string;
  max_id?: string;
  include_nsfw?: boolean;
  scope?: SearchScope;
  sort_by?: 'timestamp' | 'relevance';
  sort_order?: 'asc' | 'desc';
  hits_per_page?: number;
  page?: number;
}

export interface SearchResult {
  messages: Array<Omit<SerializedMessage, 'referenced_message'>>;
  channels: Array<Record<string, unknown>>;
  threads?: Array<Record<string, unknown>>;
  total: number;
  hits_per_page: number;
  page: number;
}

/**
 * Sanitizes an untrusted user query string into safe double-quoted FTS5 phrase/token syntax.
 * Strips NUL bytes, splits on whitespace, doubles internal `"`, and wraps each token in `"..."`.
 */
export function sanitizeFts5Query(raw: string): string | null {
  const cleaned = raw.replace(/\u0000/g, '').trim();
  if (!cleaned) return null;
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ');
}

/** Sanitizes an exact contiguous phrase into a single quoted FTS5 string literal. */
export function sanitizeFts5Phrase(raw: string): string | null {
  const cleaned = raw.replace(/\u0000/g, '').trim();
  if (!cleaned) return null;
  return `"${cleaned.replace(/"/g, '""')}"`;
}

function emptyResult(hitsPerPage: number, page: number): SearchResult {
  return {
    messages: [],
    channels: [],
    total: 0,
    hits_per_page: hitsPerPage,
    page,
  };
}

function serializeSearchChannel(db: AppDatabase, row: ChannelRow, currentUserId: string): Record<string, unknown> {
  if (THREAD_CHANNEL_TYPES.has(row.type)) {
    const parsedMeta = safeJsonParse<Record<string, unknown>>(row.thread_metadata_json, {});
    const createdIso = toIsoTimestamp((parsedMeta.create_timestamp as string | undefined) ?? row.created_at);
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
      message_count: row.message_count,
      member_count: row.member_count,
      thread_metadata: {
        archived: Boolean(parsedMeta.archived),
        auto_archive_duration: parsedMeta.auto_archive_duration ?? DEFAULT_THREAD_AUTO_ARCHIVE_DURATION,
        archive_timestamp: toIsoTimestamp((parsedMeta.archive_timestamp as string | undefined) ?? createdIso),
        locked: Boolean(parsedMeta.locked),
        create_timestamp: createdIso,
      },
    };
  }

  if (row.type === ChannelTypes.DM || row.type === ChannelTypes.GROUP_DM) {
    const recipientRows = db.sqlite
      .query('SELECT user_id FROM dm_recipients WHERE channel_id = ?')
      .all(row.id) as Array<{ user_id: string }>;
    return {
      id: row.id,
      type: row.type,
      last_message_id: row.last_message_id,
      last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
      recipient_ids: recipientRows.map((r) => r.user_id).filter((id) => id !== currentUserId),
      ...(row.type === ChannelTypes.GROUP_DM ? { name: row.name, owner_id: row.owner_id } : {}),
    };
  }

  return {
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
  };
}

/** Domain service executing permission-scoped SQLite FTS5 message search. */
export class SearchService {
  private readonly db: AppDatabase;
  private readonly attachmentService?: AttachmentService;

  constructor(deps: SearchServiceDeps) {
    this.db = deps.db;
    this.attachmentService = deps.attachmentService;
  }

  private isGuildChannelSearchable(channel: ChannelRow, userId: string): boolean {
    if (!channel.guild_id || !isTextCapableChannelType(channel.type)) return false;
    const perms = computeChannelPermissions(this.db, channel.guild_id, channel.id, userId);
    return (
      hasPermission(perms, PermissionBits.VIEW_CHANNEL) &&
      hasPermission(perms, PermissionBits.READ_MESSAGE_HISTORY)
    );
  }

  private getAccessibleGuildChannels(guildId: string, userId: string): ChannelRow[] {
    const channels = this.db.sqlite
      .query('SELECT * FROM channels WHERE guild_id = ?')
      .all(guildId) as ChannelRow[];
    return channels.filter((ch) => this.isGuildChannelSearchable(ch, userId));
  }

  private getAllAccessibleGuildChannels(userId: string): ChannelRow[] {
    const guildRows = this.db.sqlite
      .query('SELECT guild_id FROM guild_members WHERE user_id = ?')
      .all(userId) as Array<{ guild_id: string }>;
    const accessible: ChannelRow[] = [];
    for (const g of guildRows) {
      accessible.push(...this.getAccessibleGuildChannels(g.guild_id, userId));
    }
    return accessible;
  }

  private getAccessibleDmChannels(userId: string, openOnly: boolean): ChannelRow[] {
    const querySql = openOnly
      ? `SELECT c.* FROM channels c
         JOIN dm_recipients dr ON dr.channel_id = c.id
         WHERE dr.user_id = ? AND dr.closed = 0 AND c.type IN (?, ?, ?)`
      : `SELECT c.* FROM channels c
         JOIN dm_recipients dr ON dr.channel_id = c.id
         WHERE dr.user_id = ? AND c.type IN (?, ?, ?)`;
    return this.db.sqlite
      .query(querySql)
      .all(userId, ChannelTypes.DM, ChannelTypes.GROUP_DM, ChannelTypes.DM_PERSONAL_NOTES) as ChannelRow[];
  }

  private resolveTargetChannels(query: SearchQuery): ChannelRow[] {
    const { userId } = query;
    const scope = query.scope ?? 'current';
    const requestedIds = query.channel_ids ?? query.channel_id;
    let candidates: ChannelRow[] = [];

    switch (scope) {
      case 'all_guilds':
        candidates = this.getAllAccessibleGuildChannels(userId);
        break;
      case 'open_dms':
        candidates = this.getAccessibleDmChannels(userId, true);
        break;
      case 'all_dms':
        candidates = this.getAccessibleDmChannels(userId, false);
        break;
      case 'all':
        candidates = [...this.getAllAccessibleGuildChannels(userId), ...this.getAccessibleDmChannels(userId, false)];
        break;
      case 'open_dms_and_all_guilds':
        candidates = [...this.getAllAccessibleGuildChannels(userId), ...this.getAccessibleDmChannels(userId, true)];
        break;
      case 'current':
      default: {
        if (query.context_guild_id) {
          const guild = this.db.sqlite
            .query('SELECT id FROM guilds WHERE id = ?')
            .get(query.context_guild_id) as { id: string } | null;
          if (!guild) {
            throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
          }
          const member = this.db.sqlite
            .query('SELECT 1 FROM guild_members WHERE guild_id = ? AND user_id = ?')
            .get(query.context_guild_id, userId);
          if (!member) {
            throw new MissingAccessError();
          }
          candidates = this.getAccessibleGuildChannels(query.context_guild_id, userId);
        } else if (query.context_channel_id) {
          const access = resolveChannelAccess(this.db, query.context_channel_id, userId, {
            requireTextCapable: true,
          });
          if (
            access.isGuild &&
            !access.isOwner &&
            !hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)
          ) {
            return [];
          }
          candidates = [access.channel];
        } else if (requestedIds && requestedIds.length > 0) {
          const uniqueIds = [...new Set(requestedIds)];
          const placeholders = uniqueIds.map(() => '?').join(', ');
          const rows = this.db.sqlite
            .query(`SELECT * FROM channels WHERE id IN (${placeholders})`)
            .all(...uniqueIds) as ChannelRow[];
          candidates = rows.filter((ch) => {
            if (isPrivateChannelType(ch.type) || ch.guild_id === null) {
              return Boolean(
                this.db.sqlite
                  .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
                  .get(ch.id, userId),
              );
            }
            return this.isGuildChannelSearchable(ch, userId);
          });
        } else {
          throw ValidationError.fromPath(
            'context',
            'CONTEXT_CHANNEL_OR_GUILD_ID_REQUIRED',
            'context_guild_id or context_channel_id is required for current scope',
          );
        }
        break;
      }
    }

    const deduped = new Map<string, ChannelRow>();
    for (const ch of candidates) {
      if (!isTextCapableChannelType(ch.type)) continue;
      if (!query.include_nsfw && ch.nsfw) continue;
      deduped.set(ch.id, ch);
    }

    if (requestedIds && requestedIds.length > 0) {
      const allowSet = new Set(requestedIds);
      for (const id of deduped.keys()) {
        if (!allowSet.has(id)) deduped.delete(id);
      }
    }

    if (query.exclude_channel_id && query.exclude_channel_id.length > 0) {
      for (const excluded of query.exclude_channel_id) {
        deduped.delete(excluded);
      }
    }

    return [...deduped.values()];
  }

  /** Searches messages across accessible channels using sanitized SQLite FTS5 queries. */
  searchMessages(query: SearchQuery): SearchResult {
    const hitsPerPage = Math.max(1, Math.min(25, Math.trunc(query.hits_per_page ?? 25)));
    const page = Math.max(1, Math.trunc(query.page ?? 1));

    const accessibleChannels = this.resolveTargetChannels(query);
    if (accessibleChannels.length === 0) {
      return emptyResult(hitsPerPage, page);
    }

    const channelMap = new Map(accessibleChannels.map((c) => [c.id, c]));
    const channelIds = [...channelMap.keys()];
    const channelPlaceholders = channelIds.map(() => '?').join(', ');

    const whereClauses: string[] = [`m.channel_id IN (${channelPlaceholders})`];
    const params: Array<string | number> = [...channelIds];
    let joinFts = false;

    if (query.content !== undefined) {
      const sanitized = sanitizeFts5Query(query.content);
      if (query.content.trim().length > 0 && sanitized === null) {
        return emptyResult(hitsPerPage, page);
      }
      if (sanitized !== null) {
        joinFts = true;
        whereClauses.push('messages_fts MATCH ?');
        params.push(sanitized);
      }
    }

    if (query.contents && query.contents.length > 0) {
      const sanitizedParts = query.contents
        .map((c) => sanitizeFts5Query(c))
        .filter((part): part is string => part !== null);
      if (sanitizedParts.length === 0) {
        return emptyResult(hitsPerPage, page);
      }
      const combinedOr = sanitizedParts.map((part) => `(${part})`).join(' OR ');
      whereClauses.push('m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?)');
      params.push(combinedOr);
    }

    if (query.exact_phrases && query.exact_phrases.length > 0) {
      for (const phrase of query.exact_phrases) {
        const sanitizedPhrase = sanitizeFts5Phrase(phrase);
        if (sanitizedPhrase === null) {
          return emptyResult(hitsPerPage, page);
        }
        whereClauses.push('m.id IN (SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?)');
        params.push(sanitizedPhrase);
      }
    }

    if (query.author_id && query.author_id.length > 0) {
      const ph = query.author_id.map(() => '?').join(', ');
      whereClauses.push(`m.author_id IN (${ph})`);
      params.push(...query.author_id);
    }

    if (query.exclude_author_id && query.exclude_author_id.length > 0) {
      const ph = query.exclude_author_id.map(() => '?').join(', ');
      whereClauses.push(`(m.author_id IS NULL OR m.author_id NOT IN (${ph}))`);
      params.push(...query.exclude_author_id);
    }

    if (query.pinned !== undefined) {
      whereClauses.push('m.pinned = ?');
      params.push(query.pinned ? 1 : 0);
    }

    if (query.mention_everyone !== undefined) {
      whereClauses.push('m.mention_everyone = ?');
      params.push(query.mention_everyone ? 1 : 0);
    }

    if (query.min_id) {
      whereClauses.push('(LENGTH(m.id) > LENGTH(?) OR (LENGTH(m.id) = LENGTH(?) AND m.id >= ?))');
      params.push(query.min_id, query.min_id, query.min_id);
    }

    if (query.max_id) {
      whereClauses.push('(LENGTH(m.id) < LENGTH(?) OR (LENGTH(m.id) = LENGTH(?) AND m.id <= ?))');
      params.push(query.max_id, query.max_id, query.max_id);
    }

    if (query.mentions && query.mentions.length > 0) {
      const ph = query.mentions.map(() => '?').join(', ');
      whereClauses.push(`EXISTS (SELECT 1 FROM json_each(m.mentions_json) WHERE value IN (${ph}))`);
      params.push(...query.mentions);
    }

    if (query.exclude_mentions && query.exclude_mentions.length > 0) {
      const ph = query.exclude_mentions.map(() => '?').join(', ');
      whereClauses.push(`NOT EXISTS (SELECT 1 FROM json_each(m.mentions_json) WHERE value IN (${ph}))`);
      params.push(...query.exclude_mentions);
    }

    const fromSql = joinFts
      ? 'FROM messages m JOIN messages_fts ON messages_fts.message_id = m.id'
      : 'FROM messages m';
    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const totalRow = this.db.sqlite
      .query(`SELECT COUNT(*) AS total ${fromSql} ${whereSql}`)
      .get(...params) as { total: number };
    const total = totalRow.total;

    if (total === 0) {
      return emptyResult(hitsPerPage, page);
    }

    const dir = query.sort_order === 'asc' ? 'ASC' : 'DESC';
    const orderSql =
      query.sort_by === 'relevance' && joinFts
        ? `ORDER BY messages_fts.rank ${query.sort_order === 'asc' ? 'DESC' : 'ASC'}, LENGTH(m.id) DESC, m.id DESC`
        : `ORDER BY LENGTH(m.id) ${dir}, m.id ${dir}`;
    const offset = (page - 1) * hitsPerPage;

    const rows = this.db.sqlite
      .query(`SELECT m.* ${fromSql} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params, hitsPerPage, offset) as MessageRow[];

    const serializedMessages = serializeMessageRows(this.db, rows, {
      viewerUserId: query.userId,
      includeReferenced: false,
      formatAttachmentUrl: this.attachmentService
        ? (row) => this.attachmentService!.formatAttachmentUrl(row)
        : undefined,
    }).map(({ referenced_message: _ref, ...rest }) => rest);

    const referencedChannelIds = new Set(rows.map((r) => r.channel_id));
    const addedChannelIds = new Set<string>();
    const channels: Array<Record<string, unknown>> = [];
    const threads: Array<Record<string, unknown>> = [];

    for (const chId of referencedChannelIds) {
      const ch = channelMap.get(chId);
      if (!ch) continue;
      if (THREAD_CHANNEL_TYPES.has(ch.type)) {
        threads.push(serializeSearchChannel(this.db, ch, query.userId));
        if (ch.parent_id && !referencedChannelIds.has(ch.parent_id) && !addedChannelIds.has(ch.parent_id)) {
          const parent = this.db.sqlite
            .query('SELECT * FROM channels WHERE id = ?')
            .get(ch.parent_id) as ChannelRow | null;
          if (parent) {
            addedChannelIds.add(parent.id);
            channels.push(serializeSearchChannel(this.db, parent, query.userId));
          }
        }
      } else if (!addedChannelIds.has(ch.id)) {
        addedChannelIds.add(ch.id);
        channels.push(serializeSearchChannel(this.db, ch, query.userId));
      }
    }

    return {
      messages: serializedMessages,
      channels,
      ...(threads.length > 0 ? { threads } : {}),
      total,
      hits_per_page: hitsPerPage,
      page,
    };
  }
}
