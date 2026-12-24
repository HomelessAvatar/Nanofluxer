// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, NotFoundError, ValidationError } from '../core/Errors';
import type { SnowflakeGenerator } from '../core/Snowflake';
import type { AppDatabase } from '../db/Database';
import { canReadChannelHistory } from '../message/MessageService';

export interface ReportFlowsControllerDeps {
  db: AppDatabase;
  snowflakes: SnowflakeGenerator;
}

const ReportFlowStepSchema = z.object({
  screen_id: z.string().min(1),
  option_id: z.string().optional(),
  item_ids: z.array(z.string()).optional(),
});

const BaseSubmissionSchema = z.object({
  revision_hash: z.string().min(1),
  steps: z.array(ReportFlowStepSchema).min(1).max(20),
  locale: z.string().optional(),
});

const MessageSubmissionSchema = BaseSubmissionSchema.extend({
  channel_id: z.string().min(1),
  message_id: z.string().min(1),
  saved_item_id: z.string().optional(),
});

const UserSubmissionSchema = BaseSubmissionSchema.extend({
  user_id: z.string().min(1),
  guild_id: z.string().optional(),
});

const GuildSubmissionSchema = BaseSubmissionSchema.extend({
  guild_id: z.string().min(1),
  invite_code: z.string().optional(),
});

async function parseJson<T extends z.ZodTypeAny>(textPromise: Promise<string>, schema: T): Promise<z.infer<T>> {
  const text = await textPromise;
  let raw: unknown;
  try {
    raw = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new BadRequestError({
      code: APIErrorCodes.INVALID_FORM_BODY,
      message: 'Invalid JSON request body',
    });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw ValidationError.fromZodError(parsed.error);
  return parsed.data;
}

const FLOW_REVISION_HASH = 'nanofluxer-flow-v1';

function buildFlowDefinition(targetType: 'message' | 'user' | 'guild', locale: string) {
  return {
    target_type: targetType,
    surface: 'default',
    revision_hash: FLOW_REVISION_HASH,
    locale,
    start_screen_id: 'category',
    guidelines_url: null,
    notices: [],
    screens: [
      {
        id: 'category',
        title: `Report ${targetType}`,
        subtitle: 'Select the category that best describes the issue.',
        urgent: false,
        options_heading: 'Reason',
        options: [
          {
            id: 'spam',
            label: 'Spam or unwanted automated content',
            outcome: { type: 'submit', reason: 'spam' },
          },
          {
            id: 'harassment',
            label: 'Harassment, threats, or hate speech',
            outcome: { type: 'submit', reason: 'harassment' },
          },
          {
            id: 'illegal',
            label: 'Illegal content or severe safety issue',
            outcome: { type: 'submit', reason: 'illegal' },
          },
        ],
        checklist: null,
        next_screen_id: null,
      },
    ],
  };
}

/** Registers guided multi-step safety report flows and submission endpoints. */
export function ReportFlowsController(app: Hono<AppEnv>, deps: ReportFlowsControllerDeps): void {
  const { db, snowflakes } = deps;

  app.get('/reports/flows/:target_type', requireAuth, (ctx) => {
    const targetType = ctx.req.param('target_type');
    if (targetType !== 'message' && targetType !== 'user' && targetType !== 'guild') {
      throw ValidationError.fromPath('target_type', APIErrorCodes.INVALID_FORM_BODY, 'Invalid report target type');
    }
    const locale = ctx.req.query('locale') || 'en-US';
    return ctx.json(buildFlowDefinition(targetType, locale));
  });

  const recordSubmission = (args: {
    reporterId: string;
    targetType: 'message' | 'user' | 'guild';
    targetId: string;
    guildId: string | null;
    channelId: string | null;
    revisionHash: string;
    steps: Array<{ screen_id: string; option_id?: string; item_ids?: string[] }>;
  }) => {
    const reportId = snowflakes.generateString();
    const nowIso = new Date().toISOString();
    const reasonSummary = args.steps.map((s) => `${s.screen_id}:${s.option_id ?? 'submitted'}`).join(', ');

    const existingGuildId = args.guildId
      ? ((db.sqlite.query('SELECT id FROM guilds WHERE id = ?').get(args.guildId) as { id: string } | null)?.id ?? null)
      : null;
    const existingChannelId = args.channelId
      ? ((db.sqlite.query('SELECT id FROM channels WHERE id = ?').get(args.channelId) as { id: string } | null)?.id ?? null)
      : null;

    db.writeTransaction(() => {
      db.sqlite
        .query(
          `INSERT INTO report_submissions (
             id, reporter_id, target_type, target_id, guild_id, channel_id, revision_hash, steps_json, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?)`,
        )
        .run(
          reportId,
          args.reporterId,
          args.targetType,
          args.targetId,
          args.guildId,
          args.channelId,
          args.revisionHash,
          JSON.stringify(args.steps),
          nowIso,
        );

      db.sqlite
        .query(
          `INSERT INTO reports (id, reporter_id, target_type, target_id, guild_id, channel_id, reason, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        )
        .run(
          reportId,
          args.reporterId,
          args.targetType,
          args.targetId,
          existingGuildId,
          existingChannelId,
          reasonSummary || 'flow_submission',
          nowIso,
        );
    });

    return {
      report_id: reportId,
      status: 'submitted',
      reported_at: nowIso,
    };
  };

  app.post('/reports/flows/message/submissions', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), MessageSubmissionSchema);
    const ch = db.sqlite
      .query('SELECT guild_id FROM messages WHERE id = ? AND channel_id = ?')
      .get(body.message_id, body.channel_id) as { guild_id: string | null } | null;
    if (!ch || !canReadChannelHistory(db, body.channel_id, user.id)) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_MESSAGE, message: 'Unknown message' });
    }
    return ctx.json(
      recordSubmission({
        reporterId: user.id,
        targetType: 'message',
        targetId: body.message_id,
        guildId: ch.guild_id,
        channelId: body.channel_id,
        revisionHash: body.revision_hash,
        steps: body.steps,
      }),
    );
  });

  app.post('/reports/flows/user/submissions', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), UserSubmissionSchema);
    if (!db.sqlite.query('SELECT 1 FROM users WHERE id = ?').get(body.user_id)) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_USER, message: 'Unknown user' });
    }
    return ctx.json(
      recordSubmission({
        reporterId: user.id,
        targetType: 'user',
        targetId: body.user_id,
        guildId: body.guild_id ?? null,
        channelId: null,
        revisionHash: body.revision_hash,
        steps: body.steps,
      }),
    );
  });

  app.post('/reports/flows/guild/submissions', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    const body = await parseJson(ctx.req.text(), GuildSubmissionSchema);
    if (!db.sqlite.query('SELECT 1 FROM guilds WHERE id = ?').get(body.guild_id)) {
      throw new NotFoundError({ code: APIErrorCodes.UNKNOWN_GUILD, message: 'Unknown guild' });
    }
    return ctx.json(
      recordSubmission({
        reporterId: user.id,
        targetType: 'guild',
        targetId: body.guild_id,
        guildId: body.guild_id,
        channelId: null,
        revisionHash: body.revision_hash,
        steps: body.steps,
      }),
    );
  });
}
