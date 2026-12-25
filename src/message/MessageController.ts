// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import { parseAuditLogReasonHeader } from '../moderation/AuditLogService';
import type { AnnouncementService } from './AnnouncementService';
import type { AttachmentService } from '../media/AttachmentService';
import { withMessageBody } from './MessageBody';
import type { MessageService } from './MessageService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');

export const AllowedMentionsSchema = z.object({
  parse: z.array(z.enum(['roles', 'users', 'everyone'])).max(10).optional(),
  users: z.array(SnowflakeSchema).max(100).optional(),
  roles: z.array(SnowflakeSchema).max(100).optional(),
  replied_user: z.boolean().optional(),
});

const MessageReferenceSchema = z.object({
  message_id: SnowflakeSchema,
  channel_id: SnowflakeSchema.optional(),
  guild_id: SnowflakeSchema.optional(),
  type: z.number().int().min(0).max(1).optional(),
});

export const MessageAttachmentInputSchema = z.object({
  id: z.union([z.coerce.number().int(), z.string().min(1)]).optional(),
  upload_filename: z.string().min(1).max(1024).optional(),
  filename: z.string().min(1).max(1024).optional(),
  title: z.string().min(1).max(1024).nullish(),
  description: z.string().min(1).max(4096).nullish(),
  flags: z.number().int().min(0).optional(),
  content_type: z.string().max(255).optional(),
  file_size: z.number().int().nonnegative().optional(),
});

const PollCreateSchema = z.object({
  question: z.object({
    text: z.string().trim().min(1).max(300),
    emoji: z.null().optional(),
  }),
  answers: z
    .array(
      z.object({
        answer_id: z.number().int().optional(),
        poll_media: z.object({
          text: z.string().trim().min(1).max(300),
          emoji: z
            .object({
              id: SnowflakeSchema.nullable().optional(),
              name: z.string().max(64).nullable().optional(),
              animated: z.boolean().nullable().optional(),
            })
            .nullish(),
        }),
      }),
    )
    .min(1)
    .max(100),
  duration: z.number().int().min(1).max(768).optional(),
  allow_multiselect: z.boolean().optional(),
  anonymous_voting: z.boolean().optional(),
  results_visibility: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  layout_type: z.literal(1).optional(),
});

const SendMessageSchema = z.object({
  content: z.string().max(4000).nullish(),
  embeds: z.array(z.unknown()).max(10).optional(),
  attachments: z.array(MessageAttachmentInputSchema).max(10).optional(),
  message_reference: MessageReferenceSchema.nullish(),
  allowed_mentions: AllowedMentionsSchema.nullish(),
  poll: PollCreateSchema.nullish(),
  flags: z.number().int().min(0).optional(),
  nonce: z
    .union([z.string().min(1).max(32), z.number().int().nonnegative().transform(String)])
    .nullish(),
  tts: z.boolean().optional(),
  sticker_ids: z.array(SnowflakeSchema).max(3).nullish(),
});

const UpdatePollVotesSchema = z.object({
  answer_ids: z.array(z.number().int().min(1)).max(100),
});

const EditMessageSchema = z.object({
  content: z.string().max(4000).nullish(),
  embeds: z.array(z.unknown()).max(10).optional(),
  allowed_mentions: AllowedMentionsSchema.nullish(),
  flags: z.number().int().min(0).optional(),
  attachments: z
    .array(
      MessageAttachmentInputSchema.extend({
        // Kept as text because a number cannot hold the ID of an existing attachment.
        id: z.union([z.number().int().nonnegative().transform(String), SnowflakeSchema]).optional(),
      }),
    )
    .max(10)
    .optional(),
});

const ListMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: SnowflakeSchema.optional(),
  after: SnowflakeSchema.optional(),
  around: SnowflakeSchema.optional(),
});

const BulkDeleteSchema = z
  .object({
    message_ids: z.array(SnowflakeSchema).min(1).max(100).optional(),
    messages: z.array(SnowflakeSchema).min(1).max(100).optional(),
  })
  .transform((val, ctx) => {
    const ids = val.message_ids ?? val.messages;
    if (!ids) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'message_ids or messages is required',
        path: ['message_ids'],
      });
      return z.NEVER;
    }
    return { message_ids: ids };
  });

const MessageAckSchema = z.object({
  mention_count: z.number().int().min(0).optional(),
  manual: z.boolean().optional(),
});

const ReadStateAckSchema = z.object({
  read_states: z
    .array(
      z.object({
        channel_id: SnowflakeSchema,
        message_id: SnowflakeSchema,
        mention_count: z.number().int().min(0).optional(),
        manual: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(100),
});

const ReadStateAckBulkSchema = z.object({
  read_states: z
    .array(
      z.object({
        channel_id: SnowflakeSchema,
        message_id: SnowflakeSchema,
      }),
    )
    .min(1)
    .max(100),
});

const PinsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  before: z.string().optional(),
});

const ReactionUsersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  after: SnowflakeSchema.optional(),
});

async function parseJson<T extends z.ZodTypeAny>(
  ctx: Context<AppEnv>,
  schema: T,
  options: { allowEmpty?: boolean } = {},
): Promise<z.infer<T>> {
  let raw: unknown;
  if (options.allowEmpty) {
    const text = await ctx.req.text();
    if (!text.trim()) {
      raw = {};
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new BadRequestError({
          code: APIErrorCodes.INVALID_FORM_BODY,
          message: 'Invalid JSON request body',
        });
      }
    }
  } else {
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function parseQuery<T extends z.ZodTypeAny>(ctx: Context<AppEnv>, schema: T): z.infer<T> {
  const parsed = schema.safeParse(ctx.req.query());
  if (!parsed.success) {
    throw ValidationError.fromZodError(parsed.error);
  }
  return parsed.data;
}

function requireSnowflakeParam(value: string, field: string): string {
  const parsed = SnowflakeSchema.safeParse(value);
  if (!parsed.success) {
    throw ValidationError.fromPath(field, 'invalid_snowflake', `Invalid ${field}`);
  }
  return parsed.data;
}

function decodeEmojiParam(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface MessageControllerDeps {
  announcementService: AnnouncementService;
  messageService: MessageService;
  attachmentService: AttachmentService;
}

/** Registers message CRUD, reaction, pin, typing, and read-state HTTP endpoints. */
export function MessageController(app: Hono<AppEnv>, deps: MessageControllerDeps): void {
  const { messageService, announcementService, attachmentService } = deps;

  // ---- Messages ----
  app.post('/channels/messages/bulk', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(
      ctx,
      z.object({
        requests: z
          .array(
            z.object({
              channel_id: z.string().min(1),
              limit: z.number().int().min(1).max(100).optional(),
              before: z.string().optional(),
              after: z.string().optional(),
              around: z.string().optional(),
            }),
          )
          .max(50),
      }),
    );
    const channels = body.requests.map((req) => {
      try {
        const messages = messageService.listMessages(user.id, req.channel_id, {
          limit: req.limit ?? 50,
          before: req.before,
          after: req.after,
          around: req.around,
        });
        return { channel_id: req.channel_id, messages };
      } catch {
        return { channel_id: req.channel_id, messages: [] };
      }
    });
    return ctx.json({ channels });
  });

  app.get('/channels/:channel_id/messages', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const query = parseQuery(ctx, ListMessagesQuerySchema);
    return ctx.json(messageService.listMessages(user.id, channelId, query));
  });

  app.get('/channels/:channel_id/messages/pins', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const query = parseQuery(ctx, PinsQuerySchema);
    return ctx.json(messageService.listPinnedMessages(user.id, channelId, query));
  });

  app.get('/channels/:channel_id/messages/:message_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    return ctx.json(messageService.getMessage(user.id, channelId, messageId));
  });

  app.post('/channels/:channel_id/messages', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const message = await withMessageBody(ctx, { attachmentService, userId: user.id, channelId }, (payload) => {
      const parsed = SendMessageSchema.safeParse(payload);
      if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
      return messageService.sendMessage(user.id, channelId, parsed.data);
    });
    return ctx.json(message);
  });

  app.patch('/channels/:channel_id/messages/:message_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const message = await withMessageBody(
      ctx,
      { attachmentService, userId: user.id, channelId, editing: true },
      (payload) => {
        const parsed = EditMessageSchema.safeParse(payload);
        if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
        return messageService.editMessage(user.id, channelId, messageId, parsed.data);
      },
    );
    return ctx.json(message);
  });

  app.delete('/channels/:channel_id/messages/ack', requireAuth, (ctx) => {
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/messages/bulk-delete', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    const body = await parseJson(ctx, BulkDeleteSchema);
    await messageService.bulkDeleteMessages(user.id, channelId, body.message_ids, { reason });
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    await messageService.deleteMessage(user.id, channelId, messageId, { reason });
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id/attachments/:attachment_id', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const attachmentId = requireSnowflakeParam(ctx.req.param('attachment_id'), 'attachment_id');
    await messageService.deleteMessageAttachment(user.id, channelId, messageId, attachmentId);
    return ctx.body(null, 204);
  });

  app.post('/channels/:channel_id/messages/:message_id/crosspost', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    return ctx.json(announcementService.publish(user.id, channelId, messageId));
  });

  app.get('/channels/:channel_id/messages/:message_id/crosspost-source', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    return ctx.json(announcementService.describeSource(user.id, channelId, messageId));
  });

  app.post('/channels/:channel_id/messages/:message_id/ack', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const body = await parseJson(ctx, MessageAckSchema, { allowEmpty: true });
    messageService.ackReadState(user.id, channelId, messageId, {
      mentionCount: body.mention_count,
      manual: body.manual,
    });
    return ctx.body(null, 204);
  });

  // ---- Typing ----
  app.post('/channels/:channel_id/typing', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    messageService.startTyping(user.id, channelId);
    return ctx.body(null, 204);
  });

  // ---- Pins ----
  app.put('/channels/:channel_id/pins/:message_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    messageService.pinMessage(user.id, channelId, messageId, { reason });
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/pins/:message_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const reason = parseAuditLogReasonHeader(ctx.req.header('X-Audit-Log-Reason'));
    messageService.unpinMessage(user.id, channelId, messageId, { reason });
    return ctx.body(null, 204);
  });

  // ---- Reactions ----
  app.get('/channels/:channel_id/messages/:message_id/reactions/:emoji/users', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    const query = parseQuery(ctx, ReactionUsersQuerySchema);
    return ctx.json(messageService.listReactionUsers(user.id, channelId, messageId, emoji, query));
  });

  app.get('/channels/:channel_id/messages/:message_id/reactions/:emoji', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    const query = parseQuery(ctx, ReactionUsersQuerySchema);
    const result = messageService.listReactionUsers(user.id, channelId, messageId, emoji, query);
    ctx.header('X-Has-More', result.has_more ? 'true' : 'false');
    if (result.next_after !== null) {
      ctx.header('X-Next-After', result.next_after);
    }
    return ctx.json(result.items);
  });

  app.put('/channels/:channel_id/messages/:message_id/reactions/:emoji/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    messageService.addReaction(user.id, channelId, messageId, emoji);
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id/reactions/:emoji/@me', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    messageService.removeOwnReaction(user.id, channelId, messageId, emoji);
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id/reactions/:emoji/:target_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    const targetId = requireSnowflakeParam(ctx.req.param('target_id'), 'target_id');
    messageService.removeUserReaction(user.id, channelId, messageId, emoji, targetId);
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id/reactions/:emoji', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const emoji = decodeEmojiParam(ctx.req.param('emoji'));
    messageService.removeAllReactionsForEmoji(user.id, channelId, messageId, emoji);
    return ctx.body(null, 204);
  });

  app.delete('/channels/:channel_id/messages/:message_id/reactions', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    messageService.removeAllReactions(user.id, channelId, messageId);
    return ctx.body(null, 204);
  });

  // ---- Read States ----
  app.get('/users/@me/read-states', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    return ctx.json(messageService.listReadStates(user.id));
  });

  app.post('/read-states/ack', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, ReadStateAckSchema);
    return ctx.json({ read_states: messageService.ackReadStates(user.id, body.read_states) });
  });

  app.post('/read-states/ack-bulk', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx, ReadStateAckBulkSchema);
    messageService.ackReadStates(user.id, body.read_states);
    return ctx.body(null, 204);
  });

  // ---- Polls ----
  app.put('/channels/:channel_id/polls/:message_id/answers/@me', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const body = await parseJson(ctx, UpdatePollVotesSchema);
    messageService.updatePollVotes(user.id, channelId, messageId, body.answer_ids);
    return ctx.body(null, 204);
  });

  app.get('/channels/:channel_id/polls/:message_id/answers/:answer_id', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    const rawAnswerId = Number(ctx.req.param('answer_id'));
    if (!Number.isInteger(rawAnswerId) || rawAnswerId < 1) {
      throw ValidationError.fromPath('answer_id', 'invalid_answer_id', 'Invalid poll answer ID');
    }
    const query = parseQuery(ctx, ReactionUsersQuerySchema);
    return ctx.json(messageService.listPollAnswerVoters(user.id, channelId, messageId, rawAnswerId, query));
  });

  app.post('/channels/:channel_id/polls/:message_id/expire', requireAuth, (ctx) => {
    const user = ctx.get('user')!;
    const channelId = requireSnowflakeParam(ctx.req.param('channel_id'), 'channel_id');
    const messageId = requireSnowflakeParam(ctx.req.param('message_id'), 'message_id');
    return ctx.json(messageService.expirePoll(user.id, channelId, messageId));
  });
}
