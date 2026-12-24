// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AppDatabase } from '../db/Database';

export interface EmojiRow {
  id: string;
  guild_id: string;
  name: string;
  creator_id: string | null;
  animated: number;
}

export interface StickerRow extends EmojiRow {
  description: string;
  tags: string;
}

function parseStickerTags(value: string): string[] {
  if (value.startsWith('[')) {
    try {
      return (JSON.parse(value) as unknown[]).map(String);
    } catch {
      // Treated as plain text below.
    }
  }
  return value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export function serializeEmoji(row: EmojiRow) {
  return { id: row.id, name: row.name, animated: Boolean(row.animated), nsfw: false };
}

export function serializeSticker(row: StickerRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tags: parseStickerTags(row.tags),
    animated: Boolean(row.animated),
    nsfw: false,
  };
}

export function listEmojiRows(db: AppDatabase, guildId: string): EmojiRow[] {
  return db.sqlite
    .query('SELECT id, guild_id, name, creator_id, animated FROM guild_emojis WHERE guild_id = ? ORDER BY created_at, id')
    .all(guildId) as EmojiRow[];
}

export function listStickerRows(db: AppDatabase, guildId: string): StickerRow[] {
  return db.sqlite
    .query(
      `SELECT id, guild_id, name, description, tags, creator_id, animated
       FROM guild_stickers WHERE guild_id = ? ORDER BY created_at, id`,
    )
    .all(guildId) as StickerRow[];
}

export function getEmojiRow(db: AppDatabase, emojiId: string): EmojiRow | null {
  return db.sqlite
    .query('SELECT id, guild_id, name, creator_id, animated FROM guild_emojis WHERE id = ?')
    .get(emojiId) as EmojiRow | null;
}

export function getStickerRow(db: AppDatabase, stickerId: string): StickerRow | null {
  return db.sqlite
    .query('SELECT id, guild_id, name, description, tags, creator_id, animated FROM guild_stickers WHERE id = ?')
    .get(stickerId) as StickerRow | null;
}

/** Replaces custom emojis the author may not use with their plain `:name:`; code blocks stay untouched. */
export function sanitizeCustomEmojis(
  db: AppDatabase,
  content: string,
  guildId: string | null,
  canUseExternal: boolean,
): string {
  if (!content.includes(':')) return content;
  return content
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/<a?:(\w{1,32}):(\d+)>/g, (token, name: string, id: string) => {
            const emoji = getEmojiRow(db, id);
            return emoji && (canUseExternal || emoji.guild_id === guildId) ? token : `:${name}:`;
          }),
    )
    .join('');
}
