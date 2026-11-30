// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, requireAuth } from '../auth/AuthMiddleware';
import { APIErrorCodes } from '../core/Constants';
import { BadRequestError, ValidationError } from '../core/Errors';
import type { SearchService } from './SearchService';

const SnowflakeSchema = z.string().regex(/^\d+$/, 'Invalid snowflake ID');

const SearchMessagesSchema = z.object({
  hits_per_page: z.number().int().min(1).max(25).optional(),
  page: z.number().int().min(1).max(400).optional(),
  max_id: SnowflakeSchema.optional(),
  min_id: SnowflakeSchema.optional(),
  content: z.string().min(1).max(1024).optional(),
  contents: z.array(z.string().min(1).max(1024)).max(100).optional(),
  exact_phrases: z.array(z.string().min(1).max(1024)).max(10).optional(),
  context_channel_id: SnowflakeSchema.optional(),
  context_guild_id: SnowflakeSchema.optional(),
  channel_id: z.array(SnowflakeSchema).max(500).optional(),
  channel_ids: z.array(SnowflakeSchema).max(500).optional(),
  exclude_channel_id: z.array(SnowflakeSchema).max(500).optional(),
  author_id: z.array(SnowflakeSchema).max(100).optional(),
  exclude_author_id: z.array(SnowflakeSchema).max(100).optional(),
  mentions: z.array(SnowflakeSchema).max(100).optional(),
  exclude_mentions: z.array(SnowflakeSchema).max(100).optional(),
  mention_everyone: z.boolean().optional(),
  pinned: z.boolean().optional(),
  sort_by: z.enum(['timestamp', 'relevance']).optional(),
  sort_order: z.enum(['asc', 'desc']).optional(),
  include_nsfw: z.boolean().optional(),
  scope: z
    .enum(['current', 'open_dms', 'all_dms', 'all_guilds', 'all', 'open_dms_and_all_guilds'])
    .optional(),
});

export interface SearchControllerDeps {
  searchService: SearchService;
}

/** Registers SQLite FTS5 message search HTTP endpoints. */
export function SearchController(app: Hono<AppEnv>, deps: SearchControllerDeps): void {
  const { searchService } = deps;

  app.post('/search/messages', requireAuth, async (ctx) => {
    const user = ctx.get('user')!;
    let raw: unknown;
    try {
      raw = await ctx.req.json();
    } catch {
      throw new BadRequestError({
        code: APIErrorCodes.INVALID_FORM_BODY,
        message: 'Invalid JSON request body',
      });
    }

    const parsed = SearchMessagesSchema.safeParse(raw);
    if (!parsed.success) {
      throw ValidationError.fromZodError(parsed.error);
    }

    const data = parsed.data;
    if (user.is_bot && (data.scope ?? 'current') !== 'current') {
      throw ValidationError.fromPath(
        'scope',
        'BOT_SEARCH_SCOPE_UNAVAILABLE',
        'Bots may only search within the current scope',
      );
    }

    return ctx.json(
      searchService.searchMessages({
        ...data,
        userId: user.id,
      }),
    );
  });
}
