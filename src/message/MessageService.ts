// SPDX-License-Identifier: AGPL-3.0-or-later

import { getEmojiRow, getStickerRow, sanitizeCustomEmojis } from '../guild/Expressions';
import { assertCanDirectMessage } from '../social/DirectMessagePolicy';
import { type Embed, extractPreviewUrls, type LinkPreviewService } from '../media/LinkPreviewService';
import type { UserPartialResponse } from '../auth/AuthService';
import {
  type AttachmentRow,
  type AttachmentService,
  type FormattedAttachmentUrl,
  sanitizeFilename,
  type SerializedAttachment,
} from '../media/AttachmentService';
import {
  APIErrorCodes,
  AuditLogActionType,
  ChannelTypes,
  MessageFlags,
  MessageTypes,
  PermissionBits,
  ReadStateFlags,
  SENDABLE_MESSAGE_FLAGS,
  TEXT_BASED_CHANNEL_TYPES,
  THREAD_CHANNEL_TYPES,
} from '../core/Constants';
import {
  BadRequestError,
  ForbiddenError,
  MissingAccessError,
  MissingPermissionsError,
  NotFoundError,
  RateLimitError,
  ApiError,
  ValidationError,
} from '../core/Errors';
import { compareSnowflakes, type SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import {
  assertThreadAllowed,
  canViewThread,
  computeChannelPermissions,
  hasPermission,
  isMemberTimedOut,
  isThreadModerator,
  type ThreadActorContext,
} from '../permissions/Permissions';
import type { EphemeralStore } from '../runtime/EphemeralStore';
import type { EventBus } from '../runtime/EventBus';
import { AuditLogService } from '../moderation/AuditLogService';

export interface MessageServiceDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
  store: EphemeralStore;
  bus?: EventBus;
  attachmentService?: AttachmentService;
  auditLogService?: AuditLogService;
  linkPreviews?: LinkPreviewService;
}

const MAX_EMBEDS_PER_MESSAGE = 10;
const PREVIEW_TYPES = new Set(['link', 'article', 'image', 'video', 'audio', 'gifv']);

export interface ChannelRow {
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
  flags: number;
  last_message_id: string | null;
  last_pin_timestamp: string | null;
  icon_hash: string | null;
  thread_metadata_json: string | null;
  message_count: number;
  member_count: number;
  starter_message_id: string | null;
  created_at: string;
}

export interface MessageRow {
  id: string;
  channel_id: string;
  guild_id: string | null;
  author_id: string | null;
  webhook_id: string | null;
  webhook_username: string | null;
  webhook_avatar_hash: string | null;
  type: number;
  content: string;
  flags: number;
  tts: number;
  pinned: number;
  mention_everyone: number;
  mentions_json: string;
  mention_roles_json: string;
  embeds_json: string;
  referenced_message_id: string | null;
  message_reference_json: string | null;
  thread_id: string | null;
  poll_json?: string | null;
  stickers_json?: string | null;
  edited_timestamp: string | null;
  created_at: string;
}

export interface PollMediaEmoji {
  id: string | null;
  name: string;
  animated?: boolean;
}

export interface PollAnswerCreateInput {
  answer_id?: number;
  poll_media: {
    text: string;
    emoji?: { id?: string | null; name?: string | null; animated?: boolean | null } | null;
  };
}

export interface PollCreateInput {
  question: { text: string; emoji?: null };
  answers: PollAnswerCreateInput[];
  duration?: number;
  allow_multiselect?: boolean;
  anonymous_voting?: boolean;
  results_visibility?: 0 | 1 | 2;
  layout_type?: number;
}

export interface StoredPollData {
  question: { text: string };
  answers: Array<{
    answer_id: number;
    poll_media: {
      text: string;
      emoji?: PollMediaEmoji;
    };
  }>;
  expiry: string;
  allow_multiselect: boolean;
  anonymous_voting: boolean;
  moderators_see_votes: boolean;
  results_visibility: 0 | 1 | 2;
  layout_type: number;
  finalized?: boolean;
}

export interface SerializedPollResults {
  is_finalized: boolean;
  total_votes: number;
  answer_counts?: Array<{ id: number; count: number; me_voted?: boolean }>;
  me_answer_ids?: number[];
}

export interface SerializedPoll {
  question: { text: string };
  answers: StoredPollData['answers'];
  expiry: string;
  allow_multiselect: boolean;
  anonymous_voting: boolean;
  moderators_see_votes: boolean;
  results_visibility: 0 | 1 | 2;
  layout_type: number;
  results: SerializedPollResults;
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

interface ReadStateRow {
  user_id: string;
  channel_id: string;
  last_message_id: string | null;
  mention_count: number;
  flags: number;
  last_viewed: number | null;
  updated_at: string;
}

export interface AllowedMentionsInput {
  parse?: Array<'roles' | 'users' | 'everyone'>;
  users?: string[];
  roles?: string[];
  replied_user?: boolean;
}

export interface MessageReferenceInput {
  message_id: string;
  channel_id?: string;
  guild_id?: string;
  type?: number;
}

export interface SendAttachmentInput {
  id?: number | string;
  upload_filename?: string;
  filename?: string;
  title?: string | null;
  description?: string | null;
  flags?: number;
  content_type?: string;
  file_size?: number;
}

export interface SendMessageInput {
  content?: string | null;
  embeds?: unknown[];
  attachments?: SendAttachmentInput[];
  message_reference?: MessageReferenceInput | null;
  allowed_mentions?: AllowedMentionsInput | null;
  poll?: PollCreateInput | null;
  flags?: number;
  nonce?: string | null;
  tts?: boolean;
  sticker_ids?: string[] | null;
}

export interface EditMessageInput {
  content?: string | null;
  embeds?: unknown[];
  allowed_mentions?: AllowedMentionsInput | null;
  flags?: number;
  /** All attachments the message should have: existing ones by ID or position, new ones by `upload_filename`. */
  attachments?: Array<Omit<SendAttachmentInput, 'id'> & { id?: string }>;
}

export interface ListMessagesQuery {
  limit?: number;
  before?: string;
  after?: string;
  around?: string;
}

export interface MessageSticker {
  id: string;
  name: string;
  animated: boolean;
}

export interface ReactionEmoji {
  id: string | null;
  name: string;
  animated?: boolean;
}

export interface ReactionSummary {
  emoji: ReactionEmoji;
  count: number;
  me: boolean;
}

export interface SerializedMessage {
  id: string;
  channel_id: string;
  guild_id: string | null;
  author: UserPartialResponse | null;
  webhook_id?: string | null;
  type: number;
  content: string;
  flags: number;
  tts: boolean;
  pinned: boolean;
  mention_everyone: boolean;
  mentions: UserPartialResponse[];
  mention_roles: string[];
  embeds: unknown[];
  attachments: SerializedAttachment[];
  reactions: ReactionSummary[];
  stickers?: MessageSticker[];
  poll?: SerializedPoll;
  message_reference?: {
    channel_id: string;
    message_id: string;
    guild_id: string | null;
    type: number;
  } | null;
  referenced_message?: Omit<SerializedMessage, 'referenced_message'> | null;
  nonce?: string | null;
  timestamp: string;
  edited_timestamp: string | null;
}

export interface ReadStateResponse {
  id: string;
  last_message_id: string | null;
  mention_count: number;
  flags: number;
  last_pin_timestamp: string | null;
}

const MAX_MESSAGE_CONTENT_LENGTH = 4000;
const MAX_REACTIONS_PER_MESSAGE = 20;
const MAX_REACTION_USERS_LIMIT = 100;
const DEFAULT_REACTION_USERS_LIMIT = 25;
const USER_MENTION_RE = /<@!?(\d+)>/g;
const ROLE_MENTION_RE = /<@&(\d+)>/g;

const EMOJI_BASE =
  '(?:[0-9#*]\\uFE0F?\\u20E3|\\p{Extended_Pictographic}(?:\\uFE0F|\\uFE0E)?(?:[\\u{1F3FB}-\\u{1F3FF}])?(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\uFE0E)?(?:[\\u{1F3FB}-\\u{1F3FF}])?)*|[\\u{1F1E6}-\\u{1F1FF}]{1,2})';
const SINGLE_UNICODE_EMOJI_RE = new RegExp(`^${EMOJI_BASE}$`, 'u');
const TAG_FLAG_RE = /^\u{1F3F4}[\u{E0061}-\u{E007A}]+\u{E007F}$/u;

/** Returns true if `value` is a single valid Unicode emoji sequence. */
export function isValidUnicodeEmoji(value: string): boolean {
  if (!value || value.length > 64) return false;
  return SINGLE_UNICODE_EMOJI_RE.test(value) || TAG_FLAG_RE.test(value);
}

/** Converts a SQLite timestamp or ISO string into an ISO 8601 UTC timestamp. */
export function toIsoTimestamp(value: string | null | undefined): string {
  if (!value) return new Date().toISOString();
  if (value.includes('T') && (value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value))) {
    return value;
  }
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

/** Parses JSON safely, returning `fallback` on empty or malformed input. */
export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isTextCapableChannelType(type: number): boolean {
  return TEXT_BASED_CHANNEL_TYPES.has(type) || THREAD_CHANNEL_TYPES.has(type);
}

export function isPrivateChannelType(type: number): boolean {
  return (
    type === ChannelTypes.DM ||
    type === ChannelTypes.GROUP_DM ||
    type === ChannelTypes.DM_PERSONAL_NOTES
  );
}

function toPartialUser(user: UserRow): UserPartialResponse {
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

export function loadPartialUsersMap(db: AppDatabase, userIds: string[]): Map<string, UserPartialResponse> {
  const map = new Map<string, UserPartialResponse>();
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.sqlite
    .query(
      `SELECT id, username, discriminator, global_name, avatar_hash, flags, is_bot FROM users WHERE id IN (${placeholders})`,
    )
    .all(...unique) as UserRow[];
  for (const row of rows) {
    map.set(row.id, toPartialUser(row));
  }
  return map;
}

export function loadReactionsMap(
  db: AppDatabase,
  messageIds: string[],
  viewerUserId?: string,
): Map<string, ReactionSummary[]> {
  const result = new Map<string, ReactionSummary[]>();
  const unique = [...new Set(messageIds)];
  if (unique.length === 0) return result;

  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.sqlite
    .query(
      `SELECT message_id, emoji, emoji_id, MAX(emoji_name) AS emoji_name, MAX(emoji_animated) AS emoji_animated,
              COUNT(*) AS count,
              MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) AS me
       FROM reactions
       WHERE message_id IN (${placeholders})
       GROUP BY message_id, emoji
       ORDER BY MIN(rowid) ASC`,
    )
    .all(viewerUserId ?? '', ...unique) as Array<{
    message_id: string;
    emoji: string;
    emoji_id: string | null;
    emoji_name: string | null;
    emoji_animated: number;
    count: number;
    me: number;
  }>;

  for (const row of rows) {
    let list = result.get(row.message_id);
    if (!list) {
      list = [];
      result.set(row.message_id, list);
    }
    list.push({
      emoji: row.emoji_id
        ? { id: row.emoji_id, name: row.emoji_name ?? '', animated: Boolean(row.emoji_animated) }
        : { id: null, name: row.emoji },
      count: row.count,
      me: Boolean(row.me),
    });
  }
  return result;
}

export function loadAttachmentsMap(
  db: AppDatabase,
  messageIds: string[],
  formatAttachmentUrl?: (row: AttachmentRow) => FormattedAttachmentUrl,
): Map<string, SerializedAttachment[]> {
  const result = new Map<string, SerializedAttachment[]>();
  const unique = [...new Set(messageIds)];
  if (unique.length === 0) return result;

  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.sqlite
    .query(
      `SELECT * FROM attachments
       WHERE message_id IN (${placeholders})
       ORDER BY LENGTH(id) ASC, id ASC`,
    )
    .all(...unique) as AttachmentRow[];

  for (const row of rows) {
    if (!row.message_id) continue;
    let list = result.get(row.message_id);
    if (!list) {
      list = [];
      result.set(row.message_id, list);
    }
    const fallbackUrl = `/media/files/${row.channel_id}/${row.id}/${encodeURIComponent(row.filename)}`;
    const formatted = formatAttachmentUrl
      ? formatAttachmentUrl(row)
      : { url: fallbackUrl, proxy_url: fallbackUrl, expires_at: null };
    list.push({
      id: row.id,
      filename: row.filename,
      ...(row.description !== null ? { description: row.description } : {}),
      content_type: row.content_type,
      content_hash: row.sha256,
      size: row.size,
      url: formatted.url,
      proxy_url: formatted.proxy_url,
      width: row.width,
      height: row.height,
      flags: row.flags,
      expires_at: formatted.expires_at,
    });
  }
  return result;
}

const CLIENT_ATTACHMENT_FLAGS = (1 << 3) | (1 << 4);

/** Attaches uploaded files to a message that was just stored. Call it inside the transaction of the message. */
export function linkAttachments(
  db: AppDatabase,
  attachments: SendAttachmentInput[],
  target: { userId: string | null; uploadChannelId: string; channelId: string; messageId: string },
): void {
  const seenIds = new Set<string>();
  for (const item of attachments) {
    const id = item.upload_filename ?? (typeof item.id === 'string' ? item.id : undefined);
    if (!id || seenIds.has(id)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid or duplicate attachment reference',
      });
    }
    seenIds.add(id);

    const row = db.sqlite
      .query(
        `SELECT flags, description FROM attachments
         WHERE id = ? AND channel_id = ? AND uploader_id IS ? AND message_id IS NULL
           AND status IN ('uploaded', 'completed')`,
      )
      .get(id, target.uploadChannelId, target.userId) as { flags: number; description: string | null } | null;
    if (!row) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Uploaded attachment not found or not ready',
      });
    }
    db.sqlite
      .query(
        `UPDATE attachments
         SET message_id = ?, channel_id = ?, description = ?, flags = ?, status = 'attached'
         WHERE id = ? AND message_id IS NULL`,
      )
      .run(
        target.messageId,
        target.channelId,
        item.description !== undefined ? item.description : row.description,
        item.flags !== undefined ? item.flags & CLIENT_ATTACHMENT_FLAGS : row.flags,
        id,
      );
  }
}

function buildStoredPoll(input: PollCreateInput): StoredPollData {
  const durationHours = Math.max(1, Math.min(768, Math.trunc(input.duration ?? 24)));
  const anonymous = Boolean(input.anonymous_voting);
  const resultsVisibility = input.results_visibility ?? (anonymous ? 2 : 0);
  return {
    question: { text: input.question.text },
    answers: input.answers.map((ans, idx) => {
      const emojiInput = ans.poll_media.emoji;
      const emojiName = typeof emojiInput?.name === 'string' && emojiInput.name.length > 0 ? emojiInput.name : undefined;
      return {
        answer_id: idx + 1,
        poll_media: {
          text: ans.poll_media.text,
          ...(emojiName
            ? {
                emoji: {
                  id: emojiInput?.id ?? null,
                  name: emojiName,
                  ...(emojiInput?.animated ? { animated: true } : {}),
                },
              }
            : {}),
        },
      };
    }),
    expiry: new Date(Date.now() + durationHours * 3_600_000).toISOString(),
    allow_multiselect: Boolean(input.allow_multiselect),
    anonymous_voting: anonymous,
    moderators_see_votes: false,
    results_visibility: resultsVisibility,
    layout_type: input.layout_type ?? 1,
    finalized: false,
  };
}

function loadPollVotesMap(
  db: AppDatabase,
  messageIds: string[],
  viewerUserId?: string,
): Map<string, { counts: Map<number, number>; total: number; viewerAnswers: Set<number> }> {
  const result = new Map<string, { counts: Map<number, number>; total: number; viewerAnswers: Set<number> }>();
  const unique = [...new Set(messageIds)];
  if (unique.length === 0) return result;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.sqlite
    .query(`SELECT message_id, answer_id, user_id FROM poll_votes WHERE message_id IN (${placeholders})`)
    .all(...unique) as Array<{ message_id: string; answer_id: number; user_id: string }>;

  for (const row of rows) {
    let entry = result.get(row.message_id);
    if (!entry) {
      entry = { counts: new Map<number, number>(), total: 0, viewerAnswers: new Set<number>() };
      result.set(row.message_id, entry);
    }
    entry.counts.set(row.answer_id, (entry.counts.get(row.answer_id) ?? 0) + 1);
    entry.total += 1;
    if (viewerUserId && row.user_id === viewerUserId) {
      entry.viewerAnswers.add(row.answer_id);
    }
  }
  return result;
}

interface WebhookIdentity {
  id: string;
  name: string;
  avatar_hash: string | null;
}

/** Builds the message author shown for webhook messages. */
export function serializeWebhookAuthor(webhook: WebhookIdentity, username?: string | null): UserPartialResponse {
  const name = username || webhook.name;
  return {
    id: webhook.id,
    username: name,
    discriminator: '0000',
    global_name: name,
    avatar: webhook.avatar_hash,
    avatar_color: null,
    bot: true,
    flags: 0,
  } as UserPartialResponse;
}

/** Batch-serializes message rows including authors, mentions, attachments, reactions, and optional referenced messages. */
export function serializeMessageRows(
  db: AppDatabase,
  rows: MessageRow[],
  options: {
    viewerUserId?: string;
    includeReferenced?: boolean;
    formatAttachmentUrl?: (row: AttachmentRow) => FormattedAttachmentUrl;
  } = {},
): SerializedMessage[] {
  if (rows.length === 0) return [];

  const includeReferenced = options.includeReferenced !== false;
  const refIds = includeReferenced
    ? [...new Set(rows.map((r) => r.referenced_message_id).filter((id): id is string => Boolean(id)))]
    : [];

  const refMap = new Map<string, MessageRow>();
  if (refIds.length > 0) {
    const placeholders = refIds.map(() => '?').join(', ');
    const refRows = db.sqlite
      .query(`SELECT * FROM messages WHERE id IN (${placeholders})`)
      .all(...refIds) as MessageRow[];
    for (const ref of refRows) {
      refMap.set(ref.id, ref);
    }
  }

  const allRows = [...rows, ...refMap.values()];
  const userIds: string[] = [];
  for (const row of allRows) {
    if (row.author_id) userIds.push(row.author_id);
    const mentions = safeJsonParse<string[]>(row.mentions_json, []);
    for (const m of mentions) {
      if (typeof m === 'string') userIds.push(m);
    }
  }

  const allMessageIds = allRows.map((r) => r.id);
  const pollMessageIds = allRows.filter((r) => Boolean(r.poll_json)).map((r) => r.id);
  const userMap = loadPartialUsersMap(db, userIds);
  const reactionsMap = loadReactionsMap(db, allMessageIds, options.viewerUserId);
  const attachmentsMap = loadAttachmentsMap(db, allMessageIds, options.formatAttachmentUrl);
  const pollVotesMap = loadPollVotesMap(db, pollMessageIds, options.viewerUserId);

  const webhookIds = [...new Set(allRows.filter((r) => !r.author_id && r.webhook_id).map((r) => r.webhook_id!))];
  const webhookMap = new Map<string, WebhookIdentity>();
  if (webhookIds.length > 0) {
    const placeholders = webhookIds.map(() => '?').join(', ');
    for (const webhook of db.sqlite
      .query(`SELECT id, name, avatar_hash FROM webhooks WHERE id IN (${placeholders})`)
      .all(...webhookIds) as WebhookIdentity[]) {
      webhookMap.set(webhook.id, webhook);
    }
  }
  const webhookAuthor = (row: MessageRow): UserPartialResponse | null => {
    if (!row.webhook_id) return null;
    const webhook = webhookMap.get(row.webhook_id) ?? { id: row.webhook_id, name: 'Deleted Webhook', avatar_hash: null };
    return serializeWebhookAuthor(
      { ...webhook, avatar_hash: row.webhook_avatar_hash ?? webhook.avatar_hash },
      row.webhook_username,
    );
  };

  const toBase = (row: MessageRow): Omit<SerializedMessage, 'referenced_message'> => {
    const mentionIds = safeJsonParse<string[]>(row.mentions_json, []);
    const mentionUsers = mentionIds
      .map((id) => userMap.get(id))
      .filter((u): u is UserPartialResponse => Boolean(u));
    const parsedRef = safeJsonParse<{
      channel_id: string;
      message_id: string;
      guild_id: string | null;
      type: number;
    } | null>(row.message_reference_json, null);

    const storedPoll = safeJsonParse<StoredPollData | null>(row.poll_json, null);
    let serializedPoll: SerializedPoll | undefined;
    if (storedPoll) {
      const voteInfo = pollVotesMap.get(row.id) ?? {
        counts: new Map<number, number>(),
        total: 0,
        viewerAnswers: new Set<number>(),
      };
      const viewerAnswerIds = Array.from(voteInfo.viewerAnswers).sort((a, b) => a - b);
      const isFinalized = Boolean(storedPoll.finalized) || Date.parse(storedPoll.expiry) <= Date.now();
      const hideCounts =
        (storedPoll.results_visibility === 2 && !isFinalized) ||
        (storedPoll.results_visibility === 1 && !isFinalized && viewerAnswerIds.length === 0);

      const results: SerializedPollResults = hideCounts
        ? {
            is_finalized: isFinalized,
            total_votes: voteInfo.total,
            ...(options.viewerUserId && viewerAnswerIds.length > 0 ? { me_answer_ids: viewerAnswerIds } : {}),
          }
        : {
            is_finalized: isFinalized,
            total_votes: voteInfo.total,
            answer_counts: storedPoll.answers
              .map((ans) => ({
                id: ans.answer_id,
                count: voteInfo.counts.get(ans.answer_id) ?? 0,
              }))
              .filter((item) => item.count > 0)
              .map((item) =>
                options.viewerUserId
                  ? { ...item, me_voted: voteInfo.viewerAnswers.has(item.id) }
                  : item,
              ),
          };

      serializedPoll = {
        question: storedPoll.question,
        answers: storedPoll.answers,
        expiry: storedPoll.expiry,
        allow_multiselect: storedPoll.allow_multiselect,
        anonymous_voting: storedPoll.anonymous_voting,
        moderators_see_votes: storedPoll.moderators_see_votes,
        results_visibility: storedPoll.results_visibility,
        layout_type: storedPoll.layout_type,
        results,
      };
    }

    return {
      id: row.id,
      channel_id: row.channel_id,
      guild_id: row.guild_id,
      author: row.author_id ? (userMap.get(row.author_id) ?? null) : webhookAuthor(row),
      ...(row.webhook_id ? { webhook_id: row.webhook_id } : {}),
      type: row.type,
      content: row.content,
      flags: row.flags,
      tts: Boolean(row.tts),
      pinned: Boolean(row.pinned),
      mention_everyone: Boolean(row.mention_everyone),
      mentions: mentionUsers,
      mention_roles: safeJsonParse<string[]>(row.mention_roles_json, []),
      ...showEmbedFiles(safeJsonParse<Embed[]>(row.embeds_json, []), attachmentsMap.get(row.id) ?? []),
      reactions: reactionsMap.get(row.id) ?? [],
      ...(row.stickers_json ? { stickers: safeJsonParse<MessageSticker[]>(row.stickers_json, []) } : {}),
      ...(serializedPoll ? { poll: serializedPoll } : {}),
      ...(parsedRef ? { message_reference: parsedRef } : {}),
      timestamp: toIsoTimestamp(row.created_at),
      edited_timestamp: row.edited_timestamp ? toIsoTimestamp(row.edited_timestamp) : null,
    };
  };

  return rows.map((row) => {
    const base = toBase(row);
    if (!includeReferenced || !row.referenced_message_id) {
      return base;
    }
    const refRow = refMap.get(row.referenced_message_id);
    return {
      ...base,
      referenced_message: refRow ? toBase(refRow) : null,
    };
  });
}

export interface ChannelAccessInfo {
  channel: ChannelRow;
  isGuild: boolean;
  permissions: bigint;
  isOwner: boolean;
  timedOut: boolean;
  isThread: boolean;
  threadArchived: boolean;
  threadLocked: boolean;
  isThreadModerator: boolean;
}

/** Resolves channel access for `userId`, enforcing DM membership or guild `VIEW_CHANNEL` / private-thread access. */
export function resolveChannelAccess(
  db: AppDatabase,
  channelId: string,
  userId: string,
  options: { requireTextCapable?: boolean } = {},
): ChannelAccessInfo {
  const channel = db.sqlite.query('SELECT * FROM channels WHERE id = ?').get(channelId) as ChannelRow | null;
  if (!channel) {
    throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
  }

  if (options.requireTextCapable && !isTextCapableChannelType(channel.type)) {
    throw new BadRequestError({
      code: APIErrorCodes.CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL,
      message: 'Cannot send messages in a non-text channel',
    });
  }

  if (isPrivateChannelType(channel.type) || channel.guild_id === null) {
    const isRecipient = Boolean(
      db.sqlite
        .query('SELECT 1 FROM dm_recipients WHERE channel_id = ? AND user_id = ?')
        .get(channel.id, userId),
    );
    const isPersonalOwner = channel.type === ChannelTypes.DM_PERSONAL_NOTES && channel.owner_id === userId;
    if (!isRecipient && !isPersonalOwner) {
      throw new MissingAccessError();
    }
    return {
      channel,
      isGuild: false,
      permissions: 0n,
      isOwner: false,
      timedOut: false,
      isThread: false,
      threadArchived: false,
      threadLocked: false,
      isThreadModerator: false,
    };
  }

  const guild = db.sqlite.query('SELECT owner_id FROM guilds WHERE id = ?').get(channel.guild_id) as {
    owner_id: string;
  } | null;
  if (!guild) {
    throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_CHANNEL, message: 'Unknown channel' });
  }

  const isOwner = guild.owner_id === userId;
  const permissions = computeChannelPermissions(db, channel.guild_id, channel.id, userId);
  const timedOut = isMemberTimedOut(db, channel.guild_id, userId);
  const isThread = THREAD_CHANNEL_TYPES.has(channel.type);

  if (isThread) {
    const meta = safeJsonParse<{ archived?: boolean; locked?: boolean; invitable?: boolean }>(
      channel.thread_metadata_json,
      {},
    );
    const isMember = Boolean(
      db.sqlite
        .query('SELECT 1 FROM thread_members WHERE thread_id = ? AND user_id = ?')
        .get(channel.id, userId),
    );
    const parentPerms = channel.parent_id
      ? computeChannelPermissions(db, channel.guild_id, channel.parent_id, userId)
      : permissions;
    const ctx: ThreadActorContext = {
      permissions: parentPerms,
      isOwner,
      timedOut,
      isThreadOwner: channel.owner_id === userId,
      isMember,
      thread: {
        type: channel.type,
        archived: Boolean(meta.archived),
        locked: Boolean(meta.locked),
        invitable: meta.invitable ?? true,
      },
    };
    assertThreadAllowed(canViewThread(ctx));
    return {
      channel,
      isGuild: true,
      permissions,
      isOwner,
      timedOut,
      isThread: true,
      threadArchived: Boolean(meta.archived),
      threadLocked: Boolean(meta.locked),
      isThreadModerator: isThreadModerator(parentPerms, { isOwner, timedOut }),
    };
  }

  if (!isOwner && !hasPermission(permissions, PermissionBits.VIEW_CHANNEL)) {
    throw new MissingAccessError();
  }

  return {
    channel,
    isGuild: true,
    permissions,
    isOwner,
    timedOut,
    isThread: false,
    threadArchived: false,
    threadLocked: false,
    isThreadModerator: false,
  };
}

/** Whether `userId` can currently see the channel. */
export function canViewChannel(db: AppDatabase, channelId: string, userId: string): boolean {
  try {
    resolveChannelAccess(db, channelId, userId);
    return true;
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}

/** Whether `userId` can currently open the channel and read its past messages. */
export function canReadChannelHistory(db: AppDatabase, channelId: string, userId: string): boolean {
  try {
    const access = resolveChannelAccess(db, channelId, userId);
    return !access.isGuild || access.isOwner || hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY);
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}

export function assertNotTimedOut(access: ChannelAccessInfo): void {
  if (access.isGuild && access.timedOut && !access.isOwner && !hasPermission(access.permissions, PermissionBits.ADMINISTRATOR)) {
    throw new ForbiddenError({
      code: APIErrorCodes.COMMUNICATION_DISABLED,
      message: 'You are timed out in this guild',
    });
  }
}

export function assertThreadMutable(access: ChannelAccessInfo): void {
  if (!access.isThread) return;
  if (access.threadLocked && !access.isThreadModerator) {
    throw new BadRequestError({
      code: APIErrorCodes.THREAD_LOCKED,
      message: 'Thread is locked',
    });
  }
  if (access.threadArchived && !access.isThreadModerator) {
    throw new BadRequestError({
      code: APIErrorCodes.THREAD_ARCHIVED,
      message: 'Thread is archived',
    });
  }
}

export function extractMentions(
  content: string,
  allowedMentions: AllowedMentionsInput | null | undefined,
  canMentionEveryone: boolean,
  repliedAuthorId: string | null,
): { mentionEveryone: boolean; userIds: string[]; roleIds: string[] } {
  const hasExplicitConfig = allowedMentions != null;
  const parseModes = allowedMentions?.parse;
  const allowUserParse = !hasExplicitConfig
    ? true
    : parseModes !== undefined
      ? parseModes.includes('users')
      : false;
  const allowRoleParse = !hasExplicitConfig
    ? true
    : parseModes !== undefined
      ? parseModes.includes('roles')
      : false;
  const allowEveryoneParse = !hasExplicitConfig
    ? true
    : parseModes !== undefined
      ? parseModes.includes('everyone')
      : false;

  const parsedUserIds = new Set<string>();
  for (const match of content.matchAll(USER_MENTION_RE)) {
    if (match[1]) parsedUserIds.add(match[1]);
  }

  const userSet = new Set<string>();
  if (allowUserParse) {
    for (const id of parsedUserIds) userSet.add(id);
  } else if (allowedMentions?.users) {
    for (const id of allowedMentions.users) {
      if (parsedUserIds.has(id)) userSet.add(id);
    }
  }
  if (repliedAuthorId && allowedMentions?.replied_user !== false) {
    userSet.add(repliedAuthorId);
  }

  const parsedRoleIds = new Set<string>();
  for (const match of content.matchAll(ROLE_MENTION_RE)) {
    if (match[1]) parsedRoleIds.add(match[1]);
  }

  const roleSet = new Set<string>();
  if (allowRoleParse) {
    for (const id of parsedRoleIds) roleSet.add(id);
  } else if (allowedMentions?.roles) {
    for (const id of allowedMentions.roles) {
      if (parsedRoleIds.has(id)) roleSet.add(id);
    }
  }

  const hasEveryoneToken = /(?:^|\s)@(?:everyone|here)(?:\s|$|[.,!?])/.test(content);
  const mentionEveryone = canMentionEveryone && allowEveryoneParse && hasEveryoneToken;

  return {
    mentionEveryone,
    userIds: [...userSet],
    roleIds: [...roleSet],
  };
}

/** Embeds sent by a client or webhook. Always `rich`, which keeps them apart from link previews. */
export function toRichEmbeds(embeds: unknown[]): Embed[] {
  return embeds.map((embed) => {
    if (typeof embed !== 'object' || embed === null || Array.isArray(embed)) {
      throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Embeds must be objects' });
    }
    // Proxy addresses are ours to fill in.
    const text = JSON.stringify(embed, (key, value) => (key === 'proxy_url' || key === 'proxy_icon_url' ? undefined : value));
    return { ...(JSON.parse(text) as Embed), type: 'rich' };
  });
}

const EMBED_FILE_SLOTS = ['image', 'thumbnail'] as const;
const EMBED_FILE_PREFIX = 'attachment://';

/** Name of the message's own file that an embed shows in `slot`. */
function embedFileOf(embed: Embed, slot: (typeof EMBED_FILE_SLOTS)[number]): string | null {
  const url: unknown = embed[slot]?.url;
  return typeof url === 'string' && url.startsWith(EMBED_FILE_PREFIX)
    ? sanitizeFilename(url.slice(EMBED_FILE_PREFIX.length))
    : null;
}

export function embedFilesOf(embeds: Embed[]): Set<string> {
  return new Set(embeds.flatMap((embed) => EMBED_FILE_SLOTS.flatMap((slot) => embedFileOf(embed, slot) ?? [])));
}

/** Refuses embeds that show a file their message does not have. Call it after linking the files of the message. */
export function assertEmbedFiles(db: AppDatabase, messageId: string, embeds: Embed[]): void {
  if (embedFilesOf(embeds).size === 0) return;
  const files = db.sqlite.query('SELECT filename, content_type FROM attachments WHERE message_id = ?').all(messageId) as Array<{
    filename: string;
    content_type: string | null;
  }>;
  for (const [index, embed] of embeds.entries()) {
    for (const slot of EMBED_FILE_SLOTS) {
      const name = embedFileOf(embed, slot);
      if (name === null) continue;
      const field = `embeds[${index}].${slot}.url`;
      const file = files.findLast(({ filename }) => filename === name);
      if (!file) throw ValidationError.fromPath(field, 'referenced_attachment_not_found', `The message has no file named ${name}`);
      if (!/^(image|video)\//.test(file.content_type ?? '')) {
        throw ValidationError.fromPath(field, 'attachment_must_be_image', `${name} is not a picture or video`);
      }
    }
  }
}

/** Embeds keep the name of a file, since its address can expire. Files shown by an embed are not listed twice. */
function showEmbedFiles(
  embeds: Embed[],
  attachments: SerializedAttachment[],
): { embeds: Embed[]; attachments: SerializedAttachment[] } {
  const shown = embedFilesOf(embeds);
  if (shown.size === 0) return { embeds, attachments };
  return {
    embeds: embeds.map((embed) => {
      const next = { ...embed };
      for (const slot of EMBED_FILE_SLOTS) {
        const name = embedFileOf(embed, slot);
        if (name === null) continue;
        const file = attachments.findLast(({ filename }) => filename === name);
        if (!file) {
          delete next[slot];
          continue;
        }
        const description = embed[slot]?.description ?? file.description;
        next[slot] = {
          url: file.url,
          proxy_url: file.proxy_url,
          ...(file.content_type ? { content_type: file.content_type } : {}),
          ...(file.width && file.height ? { width: file.width, height: file.height } : {}),
          ...(description ? { description } : {}),
          flags: file.flags,
        };
      }
      return next;
    }),
    attachments: attachments.filter(({ filename }) => !shown.has(filename)),
  };
}

/** Clients that edit a message send its embeds back with the addresses they received; these become file names again. */
export function restoreEmbedFiles(embeds: Embed[], files: Array<{ id: string; filename: string }>): Embed[] {
  return embeds.map((embed) => {
    const next = { ...embed };
    for (const slot of EMBED_FILE_SLOTS) {
      const media = embed[slot];
      const file = typeof media?.url === 'string' && files.find(({ id }) => media.url.includes(`/${id}/`));
      if (media && file) next[slot] = { ...media, url: `${EMBED_FILE_PREFIX}${file.filename}` };
    }
    return next;
  });
}

/** Embeds that survive an edit of the links in a message. */
export function keepRichEmbeds(embedsJson: string): Embed[] {
  return safeJsonParse<Embed[]>(embedsJson, []).filter((embed) => embed && !PREVIEW_TYPES.has(embed.type));
}

/** Domain service managing channel messages, slowmode, Unicode reactions, pins, typing, and read states. */
export class MessageService {
  private readonly db: AppDatabase;
  private readonly snowflakes: SnowflakeGenerator;
  private readonly store: EphemeralStore;
  private readonly bus?: EventBus;
  private readonly attachmentService?: AttachmentService;
  private readonly auditLog: AuditLogService;
  private readonly linkPreviews?: LinkPreviewService;
  private readonly pendingPreviews = new Set<Promise<void>>();

  constructor(deps: MessageServiceDeps) {
    this.db = deps.db;
    this.linkPreviews = deps.linkPreviews;
    // Covers messages from members, webhooks and new forum posts alike.
    if (deps.linkPreviews) deps.bus?.on('MESSAGE_CREATE', ({ channel_id, id }) => this.updatePreviews(channel_id, id));
    this.snowflakes = deps.snowflakes;
    this.store = deps.store;
    this.bus = deps.bus;
    this.attachmentService = deps.attachmentService;
    this.auditLog =
      deps.auditLogService ??
      new AuditLogService({
        db: deps.db,
        snowflakes: deps.snowflakes,
        bus: deps.bus,
      });
  }

  private getMessageRowOrThrow(channelId: string, messageId: string): MessageRow {
    const row = this.db.sqlite
      .query('SELECT * FROM messages WHERE channel_id = ? AND id = ?')
      .get(channelId, messageId) as MessageRow | null;
    if (!row) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown message' });
    }
    return row;
  }

  private formatAttachmentUrl = (row: AttachmentRow): FormattedAttachmentUrl => {
    if (this.attachmentService) {
      return this.attachmentService.formatAttachmentUrl(row);
    }
    const fallback = `/media/files/${row.channel_id}/${row.id}/${encodeURIComponent(row.filename)}`;
    return { url: fallback, proxy_url: fallback, expires_at: null };
  };

  private serializeSingle(row: MessageRow, viewerUserId?: string): SerializedMessage {
    return serializeMessageRows(this.db, [row], {
      viewerUserId,
      includeReferenced: true,
      formatAttachmentUrl: this.formatAttachmentUrl,
    })[0]!;
  }

  private assertCanReadHistory(access: ChannelAccessInfo): void {
    if (!access.isGuild || access.isOwner) return;
    if (!hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)) {
      throw new MissingPermissionsError();
    }
  }

  private canBypassSlowmode(access: ChannelAccessInfo): boolean {
    if (!access.isGuild) return true;
    if (access.isOwner) return true;
    return (
      hasPermission(access.permissions, PermissionBits.ADMINISTRATOR) ||
      hasPermission(access.permissions, PermissionBits.MANAGE_CHANNELS) ||
      hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES) ||
      hasPermission(access.permissions, PermissionBits.BYPASS_SLOWMODE)
    );
  }

  /** Reports the channel slowmode and how long `userId` still has to wait. */
  getSlowmodeState(userId: string, channelId: string): Record<string, unknown> {
    const access = resolveChannelAccess(this.db, channelId, userId);
    const rateLimit = access.channel.rate_limit_per_user ?? 0;
    const canBypass = this.canBypassSlowmode(access);
    let retryAfterMs = 0;
    if (rateLimit > 0 && !canBypass) {
      const state = this.store.peekRateLimit(`slowmode:${channelId}:${userId}`, 1, rateLimit * 1000);
      if (!state.allowed) retryAfterMs = Math.ceil(state.retryAfterSeconds * 1000);
    }
    return {
      rate_limit_per_user: rateLimit,
      retry_after_ms: retryAfterMs,
      next_send_allowed_at: retryAfterMs > 0 ? new Date(Date.now() + retryAfterMs).toISOString() : null,
      can_bypass: canBypass,
    };
  }

  /** Clears the caller's personal notes, or removes the newest `limit` messages of a guild channel they moderate. */
  async purgeMessages(userId: string, channelId: string, limit: number): Promise<number> {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    if (access.channel.type === ChannelTypes.DM_PERSONAL_NOTES) {
      return this.deleteOwnMessages(userId, { channelId });
    }
    if (!access.isGuild) {
      throw new BadRequestError({ code: APIErrorCodes.CANNOT_EXECUTE_ON_DM, message: 'Cannot purge a DM channel' });
    }
    if (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES)) {
      throw new MissingPermissionsError();
    }
    const ids = (
      this.db.sqlite
        .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY LENGTH(id) DESC, id DESC LIMIT ?')
        .all(channelId, limit) as Array<{ id: string }>
    ).map((row) => row.id);
    if (ids.length > 0) await this.bulkDeleteMessages(userId, channelId, ids);
    return ids.length;
  }

  /** Deletes messages written by `userId`, including their files, and notifies every affected channel. */
  async deleteOwnMessages(userId: string, scope: { channelId?: string; guildId?: string } = {}): Promise<number> {
    const conditions = ['m.author_id = ?'];
    const params = [userId];
    if (scope.channelId) {
      conditions.push('m.channel_id = ?');
      params.push(scope.channelId);
    }
    if (scope.guildId) {
      conditions.push('m.channel_id IN (SELECT id FROM channels WHERE guild_id = ?)');
      params.push(scope.guildId);
    }
    const where = conditions.join(' AND ');
    const { rows, storageKeys } = this.db.writeTransaction(() => {
      const found = this.db.sqlite
        .query(`SELECT m.id, m.channel_id, m.guild_id FROM messages m WHERE ${where}`)
        .all(...params) as Array<{ id: string; channel_id: string; guild_id: string | null }>;
      const files = this.db.sqlite
        .query(`SELECT a.storage_key FROM attachments a JOIN messages m ON m.id = a.message_id WHERE ${where}`)
        .all(...params) as Array<{ storage_key: string }>;
      this.db.sqlite
        .query(`DELETE FROM messages WHERE id IN (SELECT m.id FROM messages m WHERE ${where})`)
        .run(...params);

      const removedByChannel = new Map<string, number>();
      for (const row of found) removedByChannel.set(row.channel_id, (removedByChannel.get(row.channel_id) ?? 0) + 1);
      for (const [channelId, removed] of removedByChannel) {
        this.db.sqlite
          .query(
            `UPDATE channels
             SET last_message_id = (SELECT id FROM messages WHERE channel_id = channels.id ORDER BY LENGTH(id) DESC, id DESC LIMIT 1),
                 message_count = MAX(0, message_count - ?)
             WHERE id = ?`,
          )
          .run(removed, channelId);
      }
      return { rows: found, storageKeys: files.map((file) => file.storage_key) };
    });

    if (storageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(storageKeys);
    }
    const byChannel = new Map<string, { guildId: string | null; ids: string[] }>();
    for (const row of rows) {
      const entry = byChannel.get(row.channel_id) ?? { guildId: row.guild_id, ids: [] };
      entry.ids.push(row.id);
      byChannel.set(row.channel_id, entry);
    }
    for (const [channelId, { guildId, ids }] of byChannel) {
      for (let i = 0; i < ids.length; i += 100) {
        this.bus?.emit('MESSAGE_DELETE_BULK', { ids: ids.slice(i, i + 100), channel_id: channelId, guild_id: guildId });
      }
    }
    return rows.length;
  }

  /** Serializes stored rows for `viewerUserId`. */
  serializeRows(rows: MessageRow[], viewerUserId: string): SerializedMessage[] {
    return serializeMessageRows(this.db, rows, { viewerUserId, formatAttachmentUrl: this.formatAttachmentUrl });
  }

  private checkSlowmode(access: ChannelAccessInfo, userId: string): void {
    const rateLimit = access.channel.rate_limit_per_user;
    if (!access.isGuild || rateLimit <= 0 || this.canBypassSlowmode(access)) {
      return;
    }
    const result = this.store.consumeRateLimit(`slowmode:${access.channel.id}:${userId}`, 1, rateLimit * 1000);
    if (!result.allowed) {
      throw new RateLimitError({
        code: APIErrorCodes.SLOWMODE_RATE_LIMITED,
        message: 'This channel has slowmode enabled.',
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }
  }

  private resolveStickers(access: ChannelAccessInfo, stickerIds: string[]): MessageSticker[] {
    return [...new Set(stickerIds)].map((id) => {
      const sticker = getStickerRow(this.db, id);
      if (!sticker) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Unknown sticker' });
      }
      if (
        sticker.guild_id !== access.channel.guild_id &&
        !this.canUseExternal(access, PermissionBits.USE_EXTERNAL_STICKERS)
      ) {
        throw new MissingPermissionsError();
      }
      return { id, name: sticker.name, animated: Boolean(sticker.animated) };
    });
  }

  /** Sends a new message (or reply) to a guild text channel, thread, or DM. */
  sendMessage(userId: string, channelId: string, input: SendMessageInput): SerializedMessage {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertNotTimedOut(access);
    assertThreadMutable(access);

    if (access.isGuild && !access.isOwner) {
      if (!hasPermission(access.permissions, PermissionBits.SEND_MESSAGES)) {
        throw new MissingPermissionsError();
      }
      if (input.embeds && input.embeds.length > 0 && !hasPermission(access.permissions, PermissionBits.EMBED_LINKS)) {
        throw new MissingPermissionsError();
      }
    }

    if (!access.isGuild && access.channel.type === ChannelTypes.DM) {
      const recipient = this.db.sqlite
        .query('SELECT user_id FROM dm_recipients WHERE channel_id = ? AND user_id != ?')
        .get(channelId, userId) as { user_id: string } | null;
      if (recipient) assertCanDirectMessage(this.db, userId, recipient.user_id);
    }

    const rawContent = sanitizeCustomEmojis(
      this.db,
      input.content ?? '',
      access.channel.guild_id,
      this.canUseExternal(access, PermissionBits.USE_EXTERNAL_EMOJIS),
    );
    const stickers = this.resolveStickers(access, input.sticker_ids ?? []);
    const trimmedContent = rawContent.trim();
    const embeds = toRichEmbeds(input.embeds ?? []);
    const attachmentInputs = Array.isArray(input.attachments) ? input.attachments : [];

    if (attachmentInputs.length > 0 && access.isGuild && !access.isOwner) {
      if (!hasPermission(access.permissions, PermissionBits.ATTACH_FILES)) {
        throw new MissingPermissionsError();
      }
    }

    if (!trimmedContent && embeds.length === 0 && attachmentInputs.length === 0 && !input.poll && stickers.length === 0) {
      throw new BadRequestError({
        code: APIErrorCodes.CANNOT_SEND_EMPTY_MESSAGE,
        message: 'Cannot send an empty message',
      });
    }
    if (rawContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: `Message content exceeds ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
      });
    }

    let messageType: number = MessageTypes.DEFAULT;
    let referencedMessageId: string | null = null;
    let messageReferenceJson: string | null = null;
    let repliedAuthorId: string | null = null;

    if (input.message_reference) {
      const refTargetChannelId = input.message_reference.channel_id ?? channelId;
      if (refTargetChannelId !== channelId) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_REQUEST,
          message: 'Reply reference must target a message in the same channel',
        });
      }
      const refRow = this.db.sqlite
        .query('SELECT id, author_id FROM messages WHERE channel_id = ? AND id = ?')
        .get(channelId, input.message_reference.message_id) as { id: string; author_id: string | null } | null;
      if (!refRow) {
        throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Referenced message not found' });
      }
      messageType = MessageTypes.REPLY;
      referencedMessageId = refRow.id;
      repliedAuthorId = refRow.author_id;
      messageReferenceJson = JSON.stringify({
        channel_id: channelId,
        message_id: refRow.id,
        guild_id: access.channel.guild_id,
        type: input.message_reference.type ?? 0,
      });
    }

    this.checkSlowmode(access, userId);

    const canMentionEveryone =
      !access.isGuild || access.isOwner || hasPermission(access.permissions, PermissionBits.MENTION_EVERYONE);
    const mentions = extractMentions(rawContent, input.allowed_mentions, canMentionEveryone, repliedAuthorId);
    const tts =
      Boolean(input.tts) &&
      (!access.isGuild || access.isOwner || hasPermission(access.permissions, PermissionBits.SEND_TTS_MESSAGES));
    const flags = (input.flags ?? 0) & SENDABLE_MESSAGE_FLAGS;

    const messageId = this.snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const pollJson = input.poll ? JSON.stringify(buildStoredPoll(input.poll)) : null;

    this.db.writeTransaction(() => {
      this.db.sqlite
        .query(
          `INSERT INTO messages (
            id, channel_id, guild_id, author_id, type, content, flags, tts,
            mention_everyone, mentions_json, mention_roles_json, embeds_json,
            referenced_message_id, message_reference_json, poll_json, stickers_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          channelId,
          access.channel.guild_id,
          userId,
          messageType,
          rawContent,
          flags,
          tts ? 1 : 0,
          mentions.mentionEveryone ? 1 : 0,
          JSON.stringify(mentions.userIds),
          JSON.stringify(mentions.roleIds),
          JSON.stringify(embeds),
          referencedMessageId,
          messageReferenceJson,
          pollJson,
          stickers.length > 0 ? JSON.stringify(stickers) : null,
          nowIso,
        );

      if (access.isThread) {
        this.db.sqlite
          .query('UPDATE channels SET last_message_id = ?, message_count = message_count + 1 WHERE id = ?')
          .run(messageId, channelId);
      } else {
        this.db.sqlite.query('UPDATE channels SET last_message_id = ? WHERE id = ?').run(messageId, channelId);
      }

      linkAttachments(this.db, attachmentInputs, { userId, uploadChannelId: channelId, channelId, messageId });
      assertEmbedFiles(this.db, messageId, embeds);

      if (!access.isGuild) {
        this.db.sqlite.query('UPDATE dm_recipients SET closed = 0 WHERE channel_id = ?').run(channelId);
      }
    });

    this.store.clearTyping(channelId, userId);

    const row = this.getMessageRowOrThrow(channelId, messageId);
    const serialized = this.serializeSingle(row, userId);
    if (input.nonce !== undefined && input.nonce !== null) {
      serialized.nonce = input.nonce;
    }

    this.bus?.emit('MESSAGE_CREATE', {
      ...serialized,
      guild_id: access.channel.guild_id,
    } as unknown as {
      id: string;
      channel_id: string;
      guild_id: string | null;
      content: string;
      [key: string]: unknown;
    });

    return serialized;
  }

  /** Adds link previews in the background and announces them with `MESSAGE_UPDATE`. */
  updatePreviews(channelId: string, messageId: string): void {
    if (!this.linkPreviews) return;
    const task = this.buildPreviews(this.linkPreviews, channelId, messageId)
      .catch((error: unknown) => console.warn('Could not create link previews:', error))
      .finally(() => this.pendingPreviews.delete(task));
    this.pendingPreviews.add(task);
  }

  /** Resolves when all previews started so far are done. */
  async settlePreviews(): Promise<void> {
    await Promise.all(this.pendingPreviews);
  }

  private async buildPreviews(previews: LinkPreviewService, channelId: string, messageId: string): Promise<void> {
    const read = () =>
      this.db.sqlite
        .query('SELECT * FROM messages WHERE channel_id = ? AND id = ?')
        .get(channelId, messageId) as MessageRow | null;
    const row = read();
    // Copies of published messages take over the embeds of their source.
    if (!row || (row.flags & (MessageFlags.SUPPRESS_EMBEDS | MessageFlags.IS_CROSSPOST)) !== 0) return;

    const supplied = keepRichEmbeds(row.embeds_json);
    const [completed, generated] = await Promise.all([
      previews.completeEmbeds(supplied),
      this.mayEmbedLinks(row) ? previews.previewContent(row.content) : [],
    ]);
    const embedsJson = JSON.stringify([...completed, ...generated].slice(0, MAX_EMBEDS_PER_MESSAGE));

    // The message may have been edited or deleted while the pages were loading.
    const latest = read();
    if (!latest || latest.content !== row.content || latest.embeds_json !== row.embeds_json) return;
    if ((latest.flags & MessageFlags.SUPPRESS_EMBEDS) !== 0 || latest.embeds_json === embedsJson) return;
    this.db.sqlite.query('UPDATE messages SET embeds_json = ? WHERE id = ?').run(embedsJson, messageId);
    this.bus?.emit('MESSAGE_UPDATE', {
      ...this.serializeSingle({ ...latest, embeds_json: embedsJson }, latest.author_id ?? ''),
      guild_id: latest.guild_id,
    } as unknown as { id: string; channel_id: string; guild_id?: string | null; [key: string]: unknown });
  }

  private mayEmbedLinks(row: MessageRow): boolean {
    if (!row.author_id || !row.guild_id) return true;
    try {
      const access = resolveChannelAccess(this.db, row.channel_id, row.author_id, { requireTextCapable: true });
      return access.isOwner || hasPermission(access.permissions, PermissionBits.EMBED_LINKS);
    } catch {
      return false;
    }
  }

  /** Lists channel messages in reverse chronological order with Snowflake cursor pagination. */
  listMessages(userId: string, channelId: string, query: ListMessagesQuery = {}): SerializedMessage[] {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)) {
      return [];
    }

    const limit = Math.max(1, Math.min(100, Math.trunc(query.limit ?? 50)));
    let rows: MessageRow[];

    if (query.around) {
      const halfBefore = Math.floor(limit / 2);
      const newerCountLimit = Math.max(0, halfBefore);
      const newer = newerCountLimit > 0
        ? (this.db.sqlite
            .query(
              `SELECT * FROM messages
               WHERE channel_id = ? AND (LENGTH(id) > LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id > ?))
               ORDER BY LENGTH(id) ASC, id ASC
               LIMIT ?`,
            )
            .all(channelId, query.around, query.around, query.around, newerCountLimit) as MessageRow[])
        : [];
      const remaining = Math.max(1, limit - newer.length);
      const olderOrEqual = this.db.sqlite
        .query(
          `SELECT * FROM messages
           WHERE channel_id = ? AND (LENGTH(id) < LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id <= ?))
           ORDER BY LENGTH(id) DESC, id DESC
           LIMIT ?`,
        )
        .all(channelId, query.around, query.around, query.around, remaining) as MessageRow[];
      rows = [...newer.reverse(), ...olderOrEqual];
    } else if (query.after) {
      const ascending = this.db.sqlite
        .query(
          `SELECT * FROM messages
           WHERE channel_id = ? AND (LENGTH(id) > LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id > ?))
           ORDER BY LENGTH(id) ASC, id ASC
           LIMIT ?`,
        )
        .all(channelId, query.after, query.after, query.after, limit) as MessageRow[];
      rows = ascending.reverse();
    } else if (query.before) {
      rows = this.db.sqlite
        .query(
          `SELECT * FROM messages
           WHERE channel_id = ? AND (LENGTH(id) < LENGTH(?) OR (LENGTH(id) = LENGTH(?) AND id < ?))
           ORDER BY LENGTH(id) DESC, id DESC
           LIMIT ?`,
        )
        .all(channelId, query.before, query.before, query.before, limit) as MessageRow[];
    } else {
      rows = this.db.sqlite
        .query(
          `SELECT * FROM messages
           WHERE channel_id = ?
           ORDER BY LENGTH(id) DESC, id DESC
           LIMIT ?`,
        )
        .all(channelId, limit) as MessageRow[];
    }

    return serializeMessageRows(this.db, rows, {
      viewerUserId: userId,
      includeReferenced: true,
      formatAttachmentUrl: this.formatAttachmentUrl,
    });
  }

  /** Fetches a single message by ID after verifying channel access and history permissions. */
  getMessage(userId: string, channelId: string, messageId: string): SerializedMessage {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    this.assertCanReadHistory(access);
    const row = this.getMessageRowOrThrow(channelId, messageId);
    return this.serializeSingle(row, userId);
  }

  /** Edits an existing message (only the author may modify content/embeds). */
  editMessage(userId: string, channelId: string, messageId: string, input: EditMessageInput): SerializedMessage {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);

    const existing = this.getMessageRowOrThrow(channelId, messageId);
    if (existing.type !== MessageTypes.DEFAULT && existing.type !== MessageTypes.REPLY) {
      throw new ForbiddenError({
        code: APIErrorCodes.FORBIDDEN,
        message: 'Cannot edit a system message',
      });
    }

    const newAttachments = input.attachments?.filter((item) => item.upload_filename) ?? [];
    const isAuthor = existing.author_id === userId;
    if (isAuthor) {
      assertNotTimedOut(access);
      if (
        newAttachments.length > 0 &&
        access.isGuild &&
        !access.isOwner &&
        !hasPermission(access.permissions, PermissionBits.ATTACH_FILES)
      ) {
        throw new MissingPermissionsError();
      }
    } else {
      if (input.content !== undefined || input.embeds !== undefined || newAttachments.length > 0) {
        throw new ForbiddenError({
          code: APIErrorCodes.CANNOT_EDIT_OTHER_USER_MESSAGE,
          message: 'Cannot edit a message authored by another user',
        });
      }
      if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
        throw new MissingPermissionsError();
      }
    }

    const nextContent =
      input.content !== undefined
        ? sanitizeCustomEmojis(
            this.db,
            input.content ?? '',
            access.channel.guild_id,
            this.canUseExternal(access, PermissionBits.USE_EXTERNAL_EMOJIS),
          )
        : existing.content;
    const linksChanged =
      extractPreviewUrls(nextContent).join(' ') !== extractPreviewUrls(existing.content).join(' ');
    const currentAttachments = this.db.sqlite
      .query('SELECT id, filename, storage_key FROM attachments WHERE message_id = ? ORDER BY LENGTH(id), id')
      .all(messageId) as Array<{ id: string; filename: string; storage_key: string }>;
    const nextEmbeds =
      input.embeds !== undefined
        ? restoreEmbedFiles(toRichEmbeds(input.embeds), currentAttachments)
        : linksChanged
          ? keepRichEmbeds(existing.embeds_json)
          : safeJsonParse<Embed[]>(existing.embeds_json, []);
    const kept = new Map<string, SendAttachmentInput>();
    for (const item of input.attachments ?? []) {
      if (item.upload_filename) continue;
      const attachment = currentAttachments.find(({ id }) => id === item.id) ?? currentAttachments[Number(item.id)];
      if (attachment) kept.set(attachment.id, item);
    }
    // Clients do not list files that an embed shows, so those only go away together with the embed.
    const shown = embedFilesOf(nextEmbeds);
    const removed = input.attachments
      ? currentAttachments.filter(({ id, filename }) => !kept.has(id) && !shown.has(filename))
      : [];
    const hasAttachments = currentAttachments.length - removed.length + newAttachments.length > 0;
    if (!nextContent.trim() && nextEmbeds.length === 0 && !hasAttachments && !existing.stickers_json) {
      throw new BadRequestError({
        code: APIErrorCodes.CANNOT_SEND_EMPTY_MESSAGE,
        message: 'Cannot edit a message to be empty',
      });
    }
    if (nextContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: `Message content exceeds ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
      });
    }

    const canMentionEveryone =
      !access.isGuild || access.isOwner || hasPermission(access.permissions, PermissionBits.MENTION_EVERYONE);
    const mentions =
      input.content !== undefined || input.allowed_mentions !== undefined
        ? extractMentions(nextContent, input.allowed_mentions, canMentionEveryone, null)
        : null;

    const nextFlags =
      input.flags !== undefined
        ? (existing.flags & ~SENDABLE_MESSAGE_FLAGS) | (input.flags & SENDABLE_MESSAGE_FLAGS)
        : existing.flags;

    const editedTimestamp =
      input.content !== undefined || input.embeds !== undefined
        ? new Date().toISOString()
        : existing.edited_timestamp;

    this.db.writeTransaction(() => {
      for (const { id } of removed) this.db.sqlite.query('DELETE FROM attachments WHERE id = ?').run(id);
      for (const [id, { description, flags }] of kept) {
        if (description !== undefined) {
          this.db.sqlite.query('UPDATE attachments SET description = ? WHERE id = ?').run(description, id);
        }
        if (flags !== undefined) {
          this.db.sqlite.query('UPDATE attachments SET flags = ? WHERE id = ?').run(flags & CLIENT_ATTACHMENT_FLAGS, id);
        }
      }
      linkAttachments(this.db, newAttachments, { userId, uploadChannelId: channelId, channelId, messageId });
      if (input.embeds) assertEmbedFiles(this.db, messageId, nextEmbeds);
      this.db.sqlite
        .query(
          `UPDATE messages
           SET content = ?, embeds_json = ?, flags = ?,
               mention_everyone = COALESCE(?, mention_everyone),
               mentions_json = COALESCE(?, mentions_json),
               mention_roles_json = COALESCE(?, mention_roles_json),
               edited_timestamp = ?
           WHERE id = ? AND channel_id = ?`,
        )
        .run(
          nextContent,
          JSON.stringify(nextEmbeds),
          nextFlags,
          mentions ? (mentions.mentionEveryone ? 1 : 0) : null,
          mentions ? JSON.stringify(mentions.userIds) : null,
          mentions ? JSON.stringify(mentions.roleIds) : null,
          editedTimestamp,
          messageId,
          channelId,
        );
    });

    const updated = this.getMessageRowOrThrow(channelId, messageId);
    const serialized = this.serializeSingle(updated, userId);

    this.bus?.emit('MESSAGE_UPDATE', {
      ...serialized,
      guild_id: access.channel.guild_id,
    } as unknown as {
      id: string;
      channel_id: string;
      guild_id?: string | null;
      [key: string]: unknown;
    });
    if (removed.length > 0) {
      void this.attachmentService?.deleteAttachmentFiles(removed.map((attachment) => attachment.storage_key));
    }
    const unsuppressed = (existing.flags & ~nextFlags & MessageFlags.SUPPRESS_EMBEDS) !== 0;
    if (linksChanged || input.embeds !== undefined || unsuppressed) this.updatePreviews(channelId, messageId);

    return serialized;
  }

  /** Deletes a message (allowed for the message author or moderators with `MANAGE_MESSAGES`). */
  async deleteMessage(
    userId: string,
    channelId: string,
    messageId: string,
    options: { reason?: string | null } = {},
  ): Promise<void> {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);

    const existing = this.getMessageRowOrThrow(channelId, messageId);
    const isAuthor = existing.author_id === userId;
    if (!isAuthor) {
      if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
        throw new MissingPermissionsError();
      }
    }

    const storageKeys = (
      this.db.sqlite.query('SELECT storage_key FROM attachments WHERE message_id = ?').all(messageId) as Array<{
        storage_key: string;
      }>
    ).map((r) => r.storage_key);

    this.db.writeTransaction(() => {
      this.db.sqlite.query('DELETE FROM messages WHERE id = ? AND channel_id = ?').run(messageId, channelId);

      if (access.channel.last_message_id === messageId) {
        const latest = this.db.sqlite
          .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY LENGTH(id) DESC, id DESC LIMIT 1')
          .get(channelId) as { id: string } | null;
        this.db.sqlite
          .query('UPDATE channels SET last_message_id = ? WHERE id = ?')
          .run(latest?.id ?? null, channelId);
      }

      if (access.isThread) {
        this.db.sqlite
          .query('UPDATE channels SET message_count = MAX(0, message_count - 1) WHERE id = ?')
          .run(channelId);
      }
    });

    if (storageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(storageKeys);
    }

    if (access.isGuild && access.channel.guild_id) {
      this.auditLog.record({
        guild_id: access.channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.MESSAGE_DELETE,
        target_id: messageId,
        target_type: 'message',
        options: { channel_id: channelId },
        reason: options.reason ?? null,
      });
    }

    this.bus?.emit('MESSAGE_DELETE', {
      id: messageId,
      channel_id: channelId,
      guild_id: access.channel.guild_id,
    });
  }

  async deleteMessageAttachment(
    userId: string,
    channelId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<void> {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);

    const existing = this.getMessageRowOrThrow(channelId, messageId);
    const isAuthor = existing.author_id === userId;
    if (!isAuthor) {
      if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
        throw new MissingPermissionsError();
      }
    }

    const att = this.db.sqlite
      .query('SELECT id, storage_key FROM attachments WHERE id = ? AND message_id = ?')
      .get(attachmentId, messageId) as { id: string; storage_key: string } | null;
    if (!att) {
      throw new NotFoundError({ message: 'Unknown attachment' });
    }

    this.db.sqlite.query('DELETE FROM attachments WHERE id = ? AND message_id = ?').run(attachmentId, messageId);
    if (att.storage_key && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles([att.storage_key]);
    }

    const updated = this.getMessage(userId, channelId, messageId);
    this.bus?.emit('MESSAGE_UPDATE', {
      ...updated,
      guild_id: access.channel.guild_id,
    });
  }

  /** Bulk-deletes multiple messages in a guild channel, requiring `MANAGE_MESSAGES`. */
  async bulkDeleteMessages(
    userId: string,
    channelId: string,
    messageIds: string[],
    options: { reason?: string | null } = {},
  ): Promise<void> {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    if (!access.isGuild) {
      throw new BadRequestError({
        code: APIErrorCodes.CANNOT_EXECUTE_ON_DM,
        message: 'Cannot execute bulk delete on a DM channel',
      });
    }
    if (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES)) {
      throw new MissingPermissionsError();
    }
    assertThreadMutable(access);

    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0 || uniqueIds.length > 100) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Between 1 and 100 message IDs are required',
      });
    }

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const deletedStorageKeys: string[] = [];
    const deletedIds = this.db.writeTransaction(() => {
      const existing = this.db.sqlite
        .query(`SELECT id FROM messages WHERE channel_id = ? AND id IN (${placeholders})`)
        .all(channelId, ...uniqueIds) as Array<{ id: string }>;
      if (existing.length === 0) return [] as string[];

      const existingIds = existing.map((r) => r.id);
      const delPlaceholders = existingIds.map(() => '?').join(', ');
      const attachmentRows = this.db.sqlite
        .query(`SELECT storage_key FROM attachments WHERE message_id IN (${delPlaceholders})`)
        .all(...existingIds) as Array<{ storage_key: string }>;
      for (const row of attachmentRows) {
        deletedStorageKeys.push(row.storage_key);
      }
      this.db.sqlite
        .query(`DELETE FROM messages WHERE channel_id = ? AND id IN (${delPlaceholders})`)
        .run(channelId, ...existingIds);

      const latest = this.db.sqlite
        .query('SELECT id FROM messages WHERE channel_id = ? ORDER BY LENGTH(id) DESC, id DESC LIMIT 1')
        .get(channelId) as { id: string } | null;
      this.db.sqlite
        .query('UPDATE channels SET last_message_id = ? WHERE id = ?')
        .run(latest?.id ?? null, channelId);

      if (access.isThread) {
        this.db.sqlite
          .query('UPDATE channels SET message_count = MAX(0, message_count - ?) WHERE id = ?')
          .run(existingIds.length, channelId);
      }

      return existingIds;
    });

    if (deletedStorageKeys.length > 0 && this.attachmentService) {
      await this.attachmentService.deleteAttachmentFiles(deletedStorageKeys);
    }

    if (deletedIds.length > 0) {
      if (access.channel.guild_id) {
        this.auditLog.record({
          guild_id: access.channel.guild_id,
          actor_id: userId,
          action_type: AuditLogActionType.MESSAGE_BULK_DELETE,
          target_id: null,
          options: { channel_id: channelId, count: deletedIds.length },
          reason: options.reason ?? null,
        });
      }
      this.bus?.emit('MESSAGE_DELETE_BULK', {
        ids: deletedIds,
        channel_id: channelId,
        guild_id: access.channel.guild_id,
      });
    }
  }

  /** Turns a reaction path segment (`👍` or `name:id`) into its storage key and wire format. */
  private resolveReactionEmoji(emoji: string): { key: string; emoji: ReactionEmoji; guildId: string | null } {
    const custom = /^(?:a:)?([\w-]{1,32}):(\d+)$/.exec(emoji);
    if (custom) {
      const [, name, id] = custom as unknown as [string, string, string];
      const row = getEmojiRow(this.db, id);
      return {
        key: `custom:${id}`,
        emoji: { id, name: row?.name ?? name, animated: Boolean(row?.animated) },
        guildId: row?.guild_id ?? null,
      };
    }
    if (!isValidUnicodeEmoji(emoji)) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Emoji must be a custom emoji or a single Unicode emoji',
      });
    }
    return { key: emoji, emoji: { id: null, name: emoji }, guildId: null };
  }

  /** Custom emojis of other communities need USE_EXTERNAL_EMOJIS inside a community. */
  private canUseExternal(access: ChannelAccessInfo, permission: bigint): boolean {
    return !access.isGuild || access.isOwner || hasPermission(access.permissions, permission);
  }

  /** Toggles a reaction on a message for `userId`, returning whether it was added or removed. */
  toggleReaction(
    userId: string,
    channelId: string,
    messageId: string,
    emoji: string,
  ): { added: boolean } {
    const { key: validEmoji } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    this.assertCanReadHistory(access);
    assertThreadMutable(access);
    this.getMessageRowOrThrow(channelId, messageId);

    const existing = this.db.sqlite
      .query('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .get(messageId, userId, validEmoji);

    if (existing) {
      this.removeOwnReaction(userId, channelId, messageId, emoji);
      return { added: false };
    }
    this.addReaction(userId, channelId, messageId, emoji);
    return { added: true };
  }

  /** Adds a reaction for `userId` on a message (idempotent if already present). */
  addReaction(userId: string, channelId: string, messageId: string, emoji: string): void {
    const { key: validEmoji, emoji: wireEmoji, guildId: emojiGuildId } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertNotTimedOut(access);
    assertThreadMutable(access);
    this.assertCanReadHistory(access);
    this.getMessageRowOrThrow(channelId, messageId);

    const alreadyReacted = this.db.sqlite
      .query('SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .get(messageId, userId, validEmoji);
    if (alreadyReacted) return;
    if (wireEmoji.id !== null) {
      if (emojiGuildId === null) {
        throw new BadRequestError({ code: APIErrorCodes.INVALID_FORM_BODY, message: 'Unknown custom emoji' });
      }
      if (
        emojiGuildId !== access.channel.guild_id &&
        !this.canUseExternal(access, PermissionBits.USE_EXTERNAL_EMOJIS)
      ) {
        throw new MissingPermissionsError();
      }
    }

    const existingEmojiCount = (
      this.db.sqlite
        .query('SELECT COUNT(*) AS count FROM reactions WHERE message_id = ? AND emoji = ?')
        .get(messageId, validEmoji) as { count: number }
    ).count;

    if (existingEmojiCount === 0 && access.isGuild && !access.isOwner) {
      if (!hasPermission(access.permissions, PermissionBits.ADD_REACTIONS)) {
        throw new MissingPermissionsError();
      }
      const distinctCount = (
        this.db.sqlite
          .query('SELECT COUNT(DISTINCT emoji) AS count FROM reactions WHERE message_id = ?')
          .get(messageId) as { count: number }
      ).count;
      if (distinctCount >= MAX_REACTIONS_PER_MESSAGE) {
        throw new BadRequestError({
          code: APIErrorCodes.MAX_REACTIONS,
          message: `Maximum number of reactions (${MAX_REACTIONS_PER_MESSAGE}) reached`,
        });
      }
    }

    this.db.sqlite
      .query(
        `INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, emoji_id, emoji_name, emoji_animated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        messageId,
        userId,
        validEmoji,
        wireEmoji.id,
        wireEmoji.id === null ? null : wireEmoji.name,
        wireEmoji.animated ? 1 : 0,
        new Date().toISOString(),
      );

    this.bus?.emit('MESSAGE_REACTION_ADD', {
      user_id: userId,
      channel_id: channelId,
      message_id: messageId,
      guild_id: access.channel.guild_id,
      emoji: wireEmoji,
    });
  }

  /** Removes `userId`'s own reaction from a message. */
  removeOwnReaction(userId: string, channelId: string, messageId: string, emoji: string): void {
    const { key: validEmoji, emoji: wireEmoji } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    this.assertCanReadHistory(access);
    this.getMessageRowOrThrow(channelId, messageId);

    const res = this.db.sqlite
      .query('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .run(messageId, userId, validEmoji);
    if (res.changes > 0) {
      this.bus?.emit('MESSAGE_REACTION_REMOVE', {
        user_id: userId,
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
        emoji: wireEmoji,
      });
    }
  }

  /** Removes a target user's reaction from a message (requires `MANAGE_MESSAGES` when targeting another user). */
  removeUserReaction(
    userId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    targetUserId: string,
  ): void {
    if (targetUserId === userId) {
      this.removeOwnReaction(userId, channelId, messageId, emoji);
      return;
    }
    const { key: validEmoji, emoji: wireEmoji } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
      throw new MissingPermissionsError();
    }
    this.getMessageRowOrThrow(channelId, messageId);

    const res = this.db.sqlite
      .query('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .run(messageId, targetUserId, validEmoji);
    if (res.changes > 0) {
      this.bus?.emit('MESSAGE_REACTION_REMOVE', {
        user_id: targetUserId,
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
        emoji: wireEmoji,
      });
    }
  }

  /** Removes all reactions of a specific emoji from a message (requires `MANAGE_MESSAGES`). */
  removeAllReactionsForEmoji(userId: string, channelId: string, messageId: string, emoji: string): void {
    const { key: validEmoji, emoji: wireEmoji } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
      throw new MissingPermissionsError();
    }
    this.getMessageRowOrThrow(channelId, messageId);

    const res = this.db.sqlite
      .query('DELETE FROM reactions WHERE message_id = ? AND emoji = ?')
      .run(messageId, validEmoji);
    if (res.changes > 0) {
      this.bus?.emit('MESSAGE_REACTION_REMOVE_EMOJI', {
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
        emoji: wireEmoji,
      });
    }
  }

  /** Removes all reactions from a message (requires `MANAGE_MESSAGES`). */
  removeAllReactions(userId: string, channelId: string, messageId: string): void {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    if (!access.isGuild || (!access.isOwner && !hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES))) {
      throw new MissingPermissionsError();
    }
    this.getMessageRowOrThrow(channelId, messageId);

    const res = this.db.sqlite.query('DELETE FROM reactions WHERE message_id = ?').run(messageId);
    if (res.changes > 0) {
      this.bus?.emit('MESSAGE_REACTION_REMOVE_ALL', {
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
      });
    }
  }

  /** Lists users who reacted to a message with a given emoji. */
  listReactionUsers(
    userId: string,
    channelId: string,
    messageId: string,
    emoji: string,
    options: { limit?: number; after?: string } = {},
  ): { items: UserPartialResponse[]; has_more: boolean; next_after: string | null } {
    const { key: validEmoji } = this.resolveReactionEmoji(emoji);
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    this.assertCanReadHistory(access);
    this.getMessageRowOrThrow(channelId, messageId);

    const limit = Math.max(1, Math.min(MAX_REACTION_USERS_LIMIT, Math.trunc(options.limit ?? DEFAULT_REACTION_USERS_LIMIT)));
    const rows = options.after
      ? (this.db.sqlite
          .query(
            `SELECT user_id FROM reactions
             WHERE message_id = ? AND emoji = ?
               AND (LENGTH(user_id) > LENGTH(?) OR (LENGTH(user_id) = LENGTH(?) AND user_id > ?))
             ORDER BY LENGTH(user_id) ASC, user_id ASC
             LIMIT ?`,
          )
          .all(messageId, validEmoji, options.after, options.after, options.after, limit + 1) as Array<{
          user_id: string;
        }>)
      : (this.db.sqlite
          .query(
            `SELECT user_id FROM reactions
             WHERE message_id = ? AND emoji = ?
             ORDER BY LENGTH(user_id) ASC, user_id ASC
             LIMIT ?`,
          )
          .all(messageId, validEmoji, limit + 1) as Array<{ user_id: string }>);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const userMap = loadPartialUsersMap(
      this.db,
      pageRows.map((r) => r.user_id),
    );
    const items = pageRows
      .map((r) => userMap.get(r.user_id))
      .filter((u): u is UserPartialResponse => Boolean(u));

    return {
      items,
      has_more: hasMore,
      next_after: hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1]!.user_id : null,
    };
  }

  /** Pins a message in a channel (requires `PIN_MESSAGES` in guild channels). */
  pinMessage(userId: string, channelId: string, messageId: string, options: { reason?: string | null } = {}): void {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.PIN_MESSAGES)) {
      throw new MissingPermissionsError();
    }

    const row = this.getMessageRowOrThrow(channelId, messageId);
    if (row.type !== MessageTypes.DEFAULT && row.type !== MessageTypes.REPLY) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_REQUEST,
        message: 'Cannot pin a system message',
      });
    }
    if (row.pinned) return;

    const nowIso = new Date().toISOString();
    this.db.writeTransaction(() => {
      this.db.sqlite.query('UPDATE messages SET pinned = 1 WHERE id = ? AND channel_id = ?').run(messageId, channelId);
      this.db.sqlite.query('UPDATE channels SET last_pin_timestamp = ? WHERE id = ?').run(nowIso, channelId);
    });

    if (access.isGuild && access.channel.guild_id) {
      this.auditLog.record({
        guild_id: access.channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.MESSAGE_PIN,
        target_id: row.author_id,
        target_type: 'user',
        options: { channel_id: channelId, message_id: messageId },
        reason: options.reason ?? null,
      });
    }

    const updated = this.getMessageRowOrThrow(channelId, messageId);
    this.bus?.emit('CHANNEL_PINS_UPDATE', {
      channel_id: channelId,
      guild_id: access.channel.guild_id,
      last_pin_timestamp: nowIso,
    });
    this.bus?.emit('MESSAGE_UPDATE', {
      ...this.serializeSingle(updated, userId),
      guild_id: access.channel.guild_id,
    } as unknown as {
      id: string;
      channel_id: string;
      guild_id?: string | null;
      [key: string]: unknown;
    });
  }

  /** Unpins a message in a channel (requires `PIN_MESSAGES` in guild channels). */
  unpinMessage(userId: string, channelId: string, messageId: string, options: { reason?: string | null } = {}): void {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.PIN_MESSAGES)) {
      throw new MissingPermissionsError();
    }

    const row = this.getMessageRowOrThrow(channelId, messageId);
    if (!row.pinned) return;

    this.db.sqlite.query('UPDATE messages SET pinned = 0 WHERE id = ? AND channel_id = ?').run(messageId, channelId);

    if (access.isGuild && access.channel.guild_id) {
      this.auditLog.record({
        guild_id: access.channel.guild_id,
        actor_id: userId,
        action_type: AuditLogActionType.MESSAGE_UNPIN,
        target_id: row.author_id,
        target_type: 'user',
        options: { channel_id: channelId, message_id: messageId },
        reason: options.reason ?? null,
      });
    }

    const updated = this.getMessageRowOrThrow(channelId, messageId);
    this.bus?.emit('CHANNEL_PINS_UPDATE', {
      channel_id: channelId,
      guild_id: access.channel.guild_id,
      last_pin_timestamp: access.channel.last_pin_timestamp ? toIsoTimestamp(access.channel.last_pin_timestamp) : null,
    });
    this.bus?.emit('MESSAGE_UPDATE', {
      ...this.serializeSingle(updated, userId),
      guild_id: access.channel.guild_id,
    } as unknown as {
      id: string;
      channel_id: string;
      guild_id?: string | null;
      [key: string]: unknown;
    });
  }

  /** Lists pinned messages in a channel. */
  listPinnedMessages(
    userId: string,
    channelId: string,
    options: { limit?: number; before?: string } = {},
  ): { items: Array<{ message: Omit<SerializedMessage, 'referenced_message' | 'reactions'>; pinned_at: string }>; has_more: boolean } {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.READ_MESSAGE_HISTORY)) {
      return { items: [], has_more: false };
    }

    const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 50)));
    const rows = options.before
      ? (this.db.sqlite
          .query(
            `SELECT * FROM messages
             WHERE channel_id = ? AND pinned = 1 AND created_at < ?
             ORDER BY LENGTH(id) DESC, id DESC
             LIMIT ?`,
          )
          .all(channelId, options.before, limit + 1) as MessageRow[])
      : (this.db.sqlite
          .query(
            `SELECT * FROM messages
             WHERE channel_id = ? AND pinned = 1
             ORDER BY LENGTH(id) DESC, id DESC
             LIMIT ?`,
          )
          .all(channelId, limit + 1) as MessageRow[]);

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const serialized = serializeMessageRows(this.db, sliced, {
      viewerUserId: userId,
      includeReferenced: false,
      formatAttachmentUrl: this.formatAttachmentUrl,
    });

    return {
      items: serialized.map((msg) => {
        const { reactions: _reactions, ...rest } = msg;
        return {
          message: rest,
          pinned_at: msg.timestamp,
        };
      }),
      has_more: hasMore,
    };
  }

  /** Records a typing indicator in `EphemeralStore` and emits `TYPING_START`. */
  startTyping(userId: string, channelId: string): void {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertNotTimedOut(access);
    assertThreadMutable(access);
    if (access.isGuild && !access.isOwner && !hasPermission(access.permissions, PermissionBits.SEND_MESSAGES)) {
      throw new MissingPermissionsError();
    }

    const entry = this.store.setTyping(channelId, userId);
    this.bus?.emit('TYPING_START', {
      channel_id: channelId,
      guild_id: access.channel.guild_id,
      user_id: userId,
      timestamp: Math.floor(entry.startedAt / 1000),
    });
  }

  /** Acknowledges read state for a single channel and message, returning the authoritative read state. */
  ackReadState(
    userId: string,
    channelId: string,
    messageId: string,
    options: { mentionCount?: number; manual?: boolean } = {},
  ): ReadStateResponse {
    const access = resolveChannelAccess(this.db, channelId, userId);
    const existing = this.db.sqlite
      .query('SELECT * FROM read_states WHERE user_id = ? AND channel_id = ?')
      .get(userId, channelId) as ReadStateRow | null;

    const nextLastMessageId =
      !options.manual && existing?.last_message_id && compareSnowflakes(existing.last_message_id, messageId) > 0
        ? existing.last_message_id
        : messageId;
    const nextMentionCount = Math.max(0, Math.trunc(options.mentionCount ?? 0));
    const flags = access.isThread
      ? ReadStateFlags.IS_THREAD
      : access.isGuild
        ? ReadStateFlags.IS_GUILD_CHANNEL
        : 0;
    const nowIso = new Date().toISOString();
    const lastViewed = Math.floor(Date.now() / 1000);

    this.db.sqlite
      .query(
        `INSERT INTO read_states (user_id, channel_id, last_message_id, mention_count, flags, last_viewed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, channel_id) DO UPDATE SET
           last_message_id = excluded.last_message_id,
           mention_count = excluded.mention_count,
           flags = excluded.flags,
           last_viewed = excluded.last_viewed,
           updated_at = excluded.updated_at`,
      )
      .run(userId, channelId, nextLastMessageId, nextMentionCount, flags, lastViewed, nowIso);

    this.bus?.emit('READ_STATE_UPDATE', {
      user_id: userId,
      channel_id: channelId,
      last_message_id: nextLastMessageId,
      mention_count: nextMentionCount,
    });

    return {
      id: channelId,
      last_message_id: nextLastMessageId,
      mention_count: nextMentionCount,
      flags,
      last_pin_timestamp: access.channel.last_pin_timestamp ? toIsoTimestamp(access.channel.last_pin_timestamp) : null,
    };
  }

  /** Acknowledges read states for one or more channels and returns the resulting states. */
  ackReadStates(
    userId: string,
    entries: Array<{ channel_id: string; message_id: string; mention_count?: number; manual?: boolean }>,
  ): ReadStateResponse[] {
    return entries.map((entry) =>
      this.ackReadState(userId, entry.channel_id, entry.message_id, {
        mentionCount: entry.mention_count,
        manual: entry.manual,
      }),
    );
  }

  /** Lists all recorded read states for `userId`. */
  listReadStates(userId: string): ReadStateResponse[] {
    const rows = this.db.sqlite
      .query(
        `SELECT rs.*, c.last_pin_timestamp
         FROM read_states rs
         JOIN channels c ON c.id = rs.channel_id
         WHERE rs.user_id = ?`,
      )
      .all(userId) as Array<ReadStateRow & { last_pin_timestamp: string | null }>;

    return rows.map((row) => ({
      id: row.channel_id,
      last_message_id: row.last_message_id,
      mention_count: row.mention_count,
      flags: row.flags,
      last_pin_timestamp: row.last_pin_timestamp ? toIsoTimestamp(row.last_pin_timestamp) : null,
    }));
  }

  /** Replaces the authenticated user's selected answer IDs on an active poll message. */
  updatePollVotes(userId: string, channelId: string, messageId: string, rawAnswerIds: number[]): void {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertNotTimedOut(access);
    assertThreadMutable(access);

    const row = this.getMessageRowOrThrow(channelId, messageId);
    const poll = safeJsonParse<StoredPollData | null>(row.poll_json, null);
    if (!poll) {
      throw new NotFoundError({ message: 'Poll not found' });
    }
    if (poll.finalized || Date.parse(poll.expiry) <= Date.now()) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_REQUEST,
        message: 'Poll has ended',
      });
    }

    const answerIds = [...new Set(rawAnswerIds.map((id) => Math.trunc(id)))];
    if (!poll.allow_multiselect && answerIds.length > 1) {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Poll does not allow selecting multiple answers',
      });
    }

    const validAnswerIds = new Set(poll.answers.map((a) => a.answer_id));
    for (const answerId of answerIds) {
      if (!validAnswerIds.has(answerId)) {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: `Invalid poll answer ID: ${answerId}`,
        });
      }
    }

    const existingRows = this.db.sqlite
      .query('SELECT answer_id FROM poll_votes WHERE message_id = ? AND user_id = ?')
      .all(messageId, userId) as Array<{ answer_id: number }>;
    const existingSet = new Set(existingRows.map((r) => r.answer_id));
    const nextSet = new Set(answerIds);

    const added = answerIds.filter((id) => !existingSet.has(id));
    const removed = [...existingSet].filter((id) => !nextSet.has(id));

    if (added.length === 0 && removed.length === 0) return;

    this.db.writeTransaction(() => {
      for (const answerId of removed) {
        this.db.sqlite
          .query('DELETE FROM poll_votes WHERE message_id = ? AND answer_id = ? AND user_id = ?')
          .run(messageId, answerId, userId);
      }
      for (const answerId of added) {
        this.db.sqlite
          .query('INSERT OR IGNORE INTO poll_votes (message_id, answer_id, user_id) VALUES (?, ?, ?)')
          .run(messageId, answerId, userId);
      }
    });

    for (const answerId of removed) {
      this.bus?.emit('MESSAGE_POLL_VOTE_REMOVE', {
        user_id: userId,
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
        answer_id: answerId,
      });
    }
    for (const answerId of added) {
      this.bus?.emit('MESSAGE_POLL_VOTE_ADD', {
        user_id: userId,
        channel_id: channelId,
        message_id: messageId,
        guild_id: access.channel.guild_id,
        answer_id: answerId,
      });
    }
  }

  /** Lists partial user objects for voters on a non-anonymous poll answer. */
  listPollAnswerVoters(
    userId: string,
    channelId: string,
    messageId: string,
    answerId: number,
    query: { limit?: number; after?: string } = {},
  ): { users: UserPartialResponse[] } {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    this.assertCanReadHistory(access);

    const row = this.getMessageRowOrThrow(channelId, messageId);
    const poll = safeJsonParse<StoredPollData | null>(row.poll_json, null);
    if (!poll) {
      throw new NotFoundError({ message: 'Poll not found' });
    }
    if (!poll.answers.some((a) => a.answer_id === answerId)) {
      throw new NotFoundError({ message: 'Poll answer not found' });
    }
    if (poll.anonymous_voting) {
      return { users: [] };
    }

    const limit = Math.max(1, Math.min(MAX_REACTION_USERS_LIMIT, Math.trunc(query.limit ?? DEFAULT_REACTION_USERS_LIMIT)));
    const voteRows = query.after
      ? (this.db.sqlite
          .query(
            `SELECT user_id FROM poll_votes
             WHERE message_id = ? AND answer_id = ? AND (LENGTH(user_id) > LENGTH(?) OR (LENGTH(user_id) = LENGTH(?) AND user_id > ?))
             ORDER BY LENGTH(user_id) ASC, user_id ASC
             LIMIT ?`,
          )
          .all(messageId, answerId, query.after, query.after, query.after, limit) as Array<{ user_id: string }>)
      : (this.db.sqlite
          .query(
            `SELECT user_id FROM poll_votes
             WHERE message_id = ? AND answer_id = ?
             ORDER BY LENGTH(user_id) ASC, user_id ASC
             LIMIT ?`,
          )
          .all(messageId, answerId, limit) as Array<{ user_id: string }>);

    const ids = voteRows.map((v) => v.user_id);
    const userMap = loadPartialUsersMap(this.db, ids);
    const users = ids.map((id) => userMap.get(id)).filter((u): u is UserPartialResponse => Boolean(u));
    return { users };
  }

  /** Ends a poll early and dispatches MESSAGE_UPDATE with finalized results. */
  expirePoll(userId: string, channelId: string, messageId: string): SerializedMessage {
    const access = resolveChannelAccess(this.db, channelId, userId, { requireTextCapable: true });
    assertThreadMutable(access);

    const row = this.getMessageRowOrThrow(channelId, messageId);
    const poll = safeJsonParse<StoredPollData | null>(row.poll_json, null);
    if (!poll) {
      throw new NotFoundError({ message: 'Poll not found' });
    }

    const isModerator =
      access.isGuild && (access.isOwner || hasPermission(access.permissions, PermissionBits.MANAGE_MESSAGES));
    if (row.author_id !== userId && !isModerator) {
      throw new MissingPermissionsError();
    }

    if (!poll.finalized) {
      poll.finalized = true;
      poll.expiry = new Date().toISOString();
      this.db.sqlite.query('UPDATE messages SET poll_json = ? WHERE id = ?').run(JSON.stringify(poll), messageId);
    }

    const updatedRow = this.getMessageRowOrThrow(channelId, messageId);
    const serialized = this.serializeSingle(updatedRow, userId);
    this.bus?.emit('MESSAGE_UPDATE', {
      ...serialized,
      guild_id: access.channel.guild_id,
    } as unknown as {
      id: string;
      channel_id: string;
      guild_id: string | null;
      [key: string]: unknown;
    });
    return serialized;
  }
}
