// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from 'node:crypto';
import { APIErrorCodes } from '../core/Constants';
import { ValidationError } from '../core/Errors';
import type { AppDatabase } from '../db/Database';
import type { StorageDriver } from '../storage/StorageDriver';

const MEGABYTE = 1024 * 1024;
/** Refuses tiny files that claim a huge canvas before any pixels are allocated. */
const MAX_PIXELS = 50_000_000;

interface AssetPolicy {
  maxBytes: number;
  maxDimension: number;
  animated: boolean;
}

/** Upload limits per image kind, following upstream's asset format policy. */
const ASSET_POLICIES = {
  avatar: { maxBytes: 10 * MEGABYTE, maxDimension: 1024, animated: true },
  icon: { maxBytes: 10 * MEGABYTE, maxDimension: 1024, animated: true },
  banner: { maxBytes: 10 * MEGABYTE, maxDimension: 2400, animated: true },
  splash: { maxBytes: 10 * MEGABYTE, maxDimension: 2400, animated: false },
  role_icon: { maxBytes: MEGABYTE / 4, maxDimension: 256, animated: false },
  emoji: { maxBytes: MEGABYTE / 2, maxDimension: 512, animated: true },
  sticker: { maxBytes: MEGABYTE / 2, maxDimension: 512, animated: true },
} as const satisfies Record<string, AssetPolicy>;

export type AssetKind = keyof typeof ASSET_POLICIES;

export interface ProcessedImage {
  /** Content hash; animated images carry the `a_` prefix clients look for. */
  hash: string;
  animated: boolean;
  /** Re-encoded still image, free of camera and location metadata. */
  still: Uint8Array;
  /** Original bytes of an animated image. */
  animation: Uint8Array | null;
  animationType: string | null;
}

export interface ImageChange {
  kind: AssetKind;
  /** Folder of the owner, for example `avatars/<user id>`. */
  owner: string;
  /** Name of the request field, used in validation errors. */
  field: string;
  /** Base64 or data URI; `null` removes the image and `undefined` keeps it. */
  input: string | null | undefined;
  previousHash: string | null;
}

export interface GuildImages {
  /** Files that only this guild uses. */
  keys: string[];
  emojis: string[];
  stickers: string[];
}

export interface StoredAsset {
  bytes: Uint8Array;
  contentType: string;
}

const stripAnimationPrefix = (hash: string) => (hash.startsWith('a_') ? hash.slice(2) : hash);
const isStoredHash = (hash: string | null): hash is string => hash !== null && /^(a_)?[0-9a-f]{8,64}$/.test(hash);

function isAnimatedGif(data: Buffer): boolean {
  let offset = 13 + (data[10]! & 0x80 ? 3 * 2 ** ((data[10]! & 7) + 1) : 0);
  let frames = 0;
  const skipSubBlocks = () => {
    while (offset < data.length && data[offset] !== 0) offset += data[offset]! + 1;
    offset += 1;
  };
  while (offset < data.length) {
    const marker = data[offset];
    if (marker === 0x21) {
      offset += 2;
      skipSubBlocks();
    } else if (marker === 0x2c) {
      frames += 1;
      if (frames > 1) return true;
      const flags = data[offset + 9] ?? 0;
      offset += 10 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0) + 1;
      skipSubBlocks();
    } else {
      return false;
    }
  }
  return false;
}

function isAnimatedPng(data: Buffer): boolean {
  let offset = 8;
  while (offset + 8 <= data.length) {
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') return false;
    offset += 12 + data.readUInt32BE(offset);
  }
  return false;
}

function riffChunks(data: Buffer, start: number): Array<{ type: string; raw: Buffer; body: Buffer }> {
  const chunks: Array<{ type: string; raw: Buffer; body: Buffer }> = [];
  let offset = start;
  while (offset + 8 <= data.length) {
    const size = data.readUInt32LE(offset + 4);
    const end = Math.min(data.length, offset + 8 + size + (size % 2));
    chunks.push({
      type: data.toString('latin1', offset, offset + 4),
      raw: data.subarray(offset, end),
      body: data.subarray(offset + 8, offset + 8 + size),
    });
    offset = end;
  }
  return chunks;
}

/** Builds a still WebP from the first frame of an animated one, which `Bun.Image` cannot decode itself. */
function firstWebpFrame(data: Buffer): Buffer | null {
  const frame = riffChunks(data, 12).find((chunk) => chunk.type === 'ANMF')?.body;
  if (!frame || frame.length < 24) return null;
  const header = Buffer.alloc(18);
  header.write('VP8X');
  header.writeUInt32LE(10, 4);
  header[8] = 0x10; // The frame may carry transparency.
  frame.copy(header, 12, 6, 12); // Canvas size is the size of the frame.
  const parts = riffChunks(frame, 16)
    .filter((chunk) => chunk.type === 'ALPH' || chunk.type === 'VP8 ' || chunk.type === 'VP8L')
    .map((chunk) => chunk.raw);
  const body = Buffer.concat([Buffer.from('WEBP'), header, ...parts]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function detectAnimation(data: Buffer): { type: string; stillSource: Buffer } | null {
  if (data.length < 30) return null;
  if (data.toString('latin1', 0, 4) === 'GIF8') {
    return isAnimatedGif(data) ? { type: 'image/gif', stillSource: data } : null;
  }
  if (data.readUInt32BE(0) === 0x89504e47) {
    return isAnimatedPng(data) ? { type: 'image/apng', stillSource: data } : null;
  }
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 16) === 'WEBPVP8X' && data[20]! & 0x02) {
    const frame = firstWebpFrame(data);
    return frame ? { type: 'image/webp', stillSource: frame } : null;
  }
  return null;
}

/** Validates, re-encodes, stores and serves avatars, icons, banners, emojis and stickers. */
export class AssetService {
  constructor(
    private readonly db: AppDatabase,
    private readonly storage: StorageDriver,
  ) {}

  /** Reads the row that owns an image so callers know which files an update replaces. */
  currentHashes(table: 'users' | 'guilds' | 'roles' | 'channels', id: string): Record<string, string | null> {
    return (this.db.sqlite.query(`SELECT * FROM ${table} WHERE id = ?`).get(id) ?? {}) as Record<string, string | null>;
  }

  async process(kind: AssetKind, input: string, field: string): Promise<ProcessedImage> {
    const policy = ASSET_POLICIES[kind];
    const base64 = input.startsWith('data:') ? input.slice(input.indexOf(',') + 1) : input;
    if (base64.length > Math.ceil(policy.maxBytes / 3) * 4 + 4) {
      throw ValidationError.fromPath(
        field,
        APIErrorCodes.INVALID_FORM_BODY,
        `Image must be at most ${Math.round(policy.maxBytes / 1024)} KiB`,
      );
    }
    const data = Buffer.from(base64, 'base64');
    const animation = detectAnimation(data);
    let still: Uint8Array;
    try {
      if (animation && !policy.animated) throw new Error('Animated images are not allowed here');
      still = await new Bun.Image(animation?.stillSource ?? data, { maxPixels: MAX_PIXELS })
        .resize(policy.maxDimension, policy.maxDimension, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 90 })
        .bytes();
    } catch {
      throw ValidationError.fromPath(
        field,
        APIErrorCodes.INVALID_FORM_BODY,
        `Image must be a valid ${policy.animated ? 'PNG, JPEG, WebP or GIF' : 'still PNG, JPEG or WebP'} file`,
      );
    }
    const digest = createHash('sha256').update(data).digest('hex').slice(0, 16);
    return {
      hash: animation ? `a_${digest}` : digest,
      animated: animation !== null,
      still,
      animation: animation ? data : null,
      animationType: animation?.type ?? null,
    };
  }

  /** Stores an image under `key` (without extension) and reports whether it was not there before. */
  async save(key: string, image: ProcessedImage): Promise<boolean> {
    const existed = (await this.storage.statObject?.(`assets/${key}.webp`)) != null;
    const files: Array<[string, Uint8Array]> = [[`assets/${key}.webp`, image.still]];
    if (image.animation) files.push([`assets/${key}.anim`, image.animation]);
    for (const [path, bytes] of files) {
      await this.storage.writeStream(path, new Blob([new Uint8Array(bytes)]).stream(), { maxBytes: bytes.byteLength });
    }
    return !existed;
  }

  async remove(key: string): Promise<void> {
    await this.storage.deleteObject(`assets/${key}.webp`).catch(() => undefined);
    await this.storage.deleteObject(`assets/${key}.anim`).catch(() => undefined);
  }

  async removeOwned(owner: string, hash: string | null): Promise<void> {
    if (isStoredHash(hash)) await this.remove(`${owner}/${stripAnimationPrefix(hash)}`);
  }

  /** Lists the images of a guild. Read this before deleting the guild and pass it to `removeGuildImages` afterwards. */
  listGuildImages(guildId: string): GuildImages {
    const rows = this.db.sqlite
      .query(
        `SELECT 'icons/' || id AS owner, icon_hash AS hash FROM guilds WHERE id = ?1
         UNION ALL SELECT 'banners/' || id, banner_hash FROM guilds WHERE id = ?1
         UNION ALL SELECT 'splashes/' || id, splash_hash FROM guilds WHERE id = ?1
         UNION ALL SELECT 'embed-splashes/' || id, embed_splash_hash FROM guilds WHERE id = ?1
         UNION ALL SELECT 'role-icons/' || id, icon_hash FROM roles WHERE guild_id = ?1
         UNION ALL SELECT 'avatars/' || id, avatar_hash FROM webhooks WHERE guild_id = ?1
         UNION SELECT 'avatars/' || webhook_id, webhook_avatar_hash FROM messages WHERE guild_id = ?1 AND webhook_avatar_hash IS NOT NULL
         UNION ALL SELECT 'guilds/' || guild_id || '/users/' || user_id || '/avatars', avatar_hash FROM guild_members WHERE guild_id = ?1
         UNION ALL SELECT 'guilds/' || guild_id || '/users/' || user_id || '/banners', banner_hash FROM guild_members WHERE guild_id = ?1`,
      )
      .all(guildId) as Array<{ owner: string; hash: string | null }>;
    const ids = (table: 'guild_emojis' | 'guild_stickers') =>
      (this.db.sqlite.query(`SELECT id FROM ${table} WHERE guild_id = ?`).all(guildId) as Array<{ id: string }>).map((row) => row.id);
    return {
      keys: rows.flatMap(({ owner, hash }) => (isStoredHash(hash) ? [`${owner}/${stripAnimationPrefix(hash)}`] : [])),
      emojis: ids('guild_emojis'),
      stickers: ids('guild_stickers'),
    };
  }

  /** Deletes the images of a deleted guild, except emojis and stickers that messages elsewhere still show. */
  async removeGuildImages({ keys, emojis, stickers }: GuildImages): Promise<void> {
    const used = new Set<string>();
    if (emojis.length + stickers.length > 0) {
      const messages = this.db.sqlite
        .query("SELECT content, stickers_json FROM messages WHERE content LIKE '%<%:%:%>%' OR stickers_json IS NOT NULL")
        .iterate() as Iterable<{ content: string; stickers_json: string | null }>;
      for (const { content, stickers_json } of messages) {
        for (const match of content.matchAll(/<a?:\w+:(\d+)>/g)) used.add(match[1]!);
        for (const match of (stickers_json ?? '').matchAll(/"id":"(\d+)"/g)) used.add(match[1]!);
      }
      const reactions = this.db.sqlite.query('SELECT DISTINCT emoji_id FROM reactions WHERE emoji_id IS NOT NULL').all();
      for (const { emoji_id } of reactions as Array<{ emoji_id: string }>) used.add(emoji_id);
    }
    const unused = (folder: string, ids: string[]) => ids.filter((id) => !used.has(id)).map((id) => `${folder}/${id}`);
    for (const key of [...keys, ...unused('emojis', emojis), ...unused('stickers', stickers)]) await this.remove(key);
  }

  /** Copies the image of an emoji or sticker. */
  async copy(fromKey: string, toKey: string): Promise<void> {
    for (const extension of ['webp', 'anim']) {
      const from = `assets/${fromKey}.${extension}`;
      if ((await this.storage.statObject?.(from)) == null) continue;
      const { stream, size } = await this.storage.openReadStream(from);
      await this.storage.writeStream(`assets/${toKey}.${extension}`, stream, { maxBytes: size });
    }
  }

  /**
   * Stores the new images, runs `update` with their hashes, and drops the replaced files.
   * When `update` fails, for example for a missing permission, the new files are removed again.
   */
  async apply<T>(
    changes: ImageChange[],
    update: (hashes: Array<string | null | undefined>) => T | Promise<T>,
  ): Promise<T> {
    const images = await Promise.all(
      changes.map((change) => (change.input ? this.process(change.kind, change.input, change.field) : null)),
    );
    const added: string[] = [];
    const hashes: Array<string | null | undefined> = [];
    let result: T;
    try {
      for (const [index, change] of changes.entries()) {
        const image = images[index];
        if (image) {
          const key = `${change.owner}/${stripAnimationPrefix(image.hash)}`;
          if (await this.save(key, image)) added.push(key);
        }
        hashes.push(image ? image.hash : change.input === undefined ? undefined : null);
      }
      result = await update(hashes);
    } catch (error) {
      for (const key of added) await this.remove(key);
      throw error;
    }
    for (const [index, change] of changes.entries()) {
      const hash = hashes[index];
      if (hash === undefined || !isStoredHash(change.previousHash)) continue;
      if (hash === null || stripAnimationPrefix(hash) !== stripAnimationPrefix(change.previousHash)) {
        await this.removeOwned(change.owner, change.previousHash);
      }
    }
    return result;
  }

  async read(key: string, options: { animated: boolean; png: boolean }): Promise<StoredAsset | null> {
    const readFile = async (path: string) => {
      if ((await this.storage.statObject?.(path)) == null) return null;
      const { stream } = await this.storage.openReadStream(path);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    if (options.animated) {
      const bytes = await readFile(`assets/${key}.anim`);
      if (bytes) {
        return { bytes, contentType: detectAnimation(Buffer.from(bytes))?.type ?? 'application/octet-stream' };
      }
    }
    const still = await readFile(`assets/${key}.webp`);
    if (!still) return null;
    return options.png
      ? { bytes: await new Bun.Image(still).png().bytes(), contentType: 'image/png' }
      : { bytes: still, contentType: 'image/webp' };
  }

  /** Versions before 0.5.0 kept uploaded pictures as text in the hash columns; turns them into files. */
  async importInlineImages(): Promise<number> {
    const columns: Array<{ table: string; column: string; kind: AssetKind; owner: string; key: string }> = [
      { table: 'users', column: 'avatar_hash', kind: 'avatar', owner: "'avatars/' || id", key: 'id' },
      { table: 'users', column: 'banner_hash', kind: 'banner', owner: "'banners/' || id", key: 'id' },
      { table: 'webhooks', column: 'avatar_hash', kind: 'avatar', owner: "'avatars/' || id", key: 'id' },
    ];
    let imported = 0;
    for (const { table, column, kind, owner, key } of columns) {
      const rows = this.db.sqlite
        .query(`SELECT ${key} AS id, ${owner} AS owner, ${column} AS value FROM ${table} WHERE length(${column}) > 80`)
        .all() as Array<{ id: string; owner: string; value: string }>;
      for (const row of rows) {
        let hash: string | null = null;
        try {
          const image = await this.process(kind, row.value, column);
          await this.save(`${row.owner}/${stripAnimationPrefix(image.hash)}`, image);
          hash = image.hash;
          imported += 1;
        } catch {
          // Unreadable pictures fall back to the default avatar.
        }
        this.db.sqlite
          .query(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ? AND ${column} = ?`)
          .run(hash, row.id, row.value);
      }
    }
    return imported;
  }
}
