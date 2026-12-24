// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type SafeFetch, type SafeResponse, readBody, safeFetch } from '../core/SafeFetch';
import type { AppDatabase } from '../db/Database';

const SIGNING_KEY_CONFIG = 'media.external_signing_key';
const PROBE_BYTES = 512 * 1024;
export const EMBED_MEDIA_IS_ANIMATED = 1 << 5;

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const MEDIA_TYPES: Record<string, 'video' | 'audio'> = {
  'video/mp4': 'video',
  'video/webm': 'video',
  'video/quicktime': 'video',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/ogg': 'audio',
  'audio/wav': 'audio',
  'audio/x-wav': 'audio',
  'audio/webm': 'audio',
  'audio/flac': 'audio',
  'audio/aac': 'audio',
};

export type MediaKind = 'image' | 'video' | 'audio';

export interface EmbedMedia {
  url: string;
  proxy_url: string;
  content_type?: string;
  width?: number;
  height?: number;
  description?: string;
  flags: number;
}

export function contentTypeOf(response: SafeResponse): string {
  return response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function mediaKindOf(contentType: string): MediaKind | null {
  return IMAGE_TYPES.has(contentType) ? 'image' : (MEDIA_TYPES[contentType] ?? null);
}

export function parseHttpUrl(value: unknown, base?: URL): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value.trim(), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.username = '';
    url.password = '';
    return url;
  } catch {
    return null;
  }
}

/** Shows pictures from other sites through this server, so members' IP addresses stay private. */
export class ExternalMediaService {
  readonly fetch: SafeFetch;
  private readonly db: AppDatabase;
  private readonly baseUrl: string;
  private signingKey: string | null = null;

  constructor(deps: { db: AppDatabase; publicUrl: string; fetch?: SafeFetch }) {
    this.db = deps.db;
    this.baseUrl = deps.publicUrl.replace(/\/+$/, '');
    this.fetch = deps.fetch ?? safeFetch;
  }

  /** Embeds are stored with their proxy URLs, so the key has to survive restarts. */
  private getSigningKey(): string {
    if (!this.signingKey) {
      this.db.sqlite
        .query("INSERT OR IGNORE INTO instance_config (key, value, updated_at) VALUES (?, ?, datetime('now'))")
        .run(SIGNING_KEY_CONFIG, randomBytes(32).toString('hex'));
      this.signingKey = (
        this.db.sqlite.query('SELECT value FROM instance_config WHERE key = ?').get(SIGNING_KEY_CONFIG) as { value: string }
      ).value;
    }
    return this.signingKey;
  }

  private sign(encodedUrl: string): string {
    return createHmac('sha256', this.getSigningKey()).update(`external:${encodedUrl}`).digest('base64url');
  }

  proxyUrl(url: string): string {
    const encoded = Buffer.from(url, 'utf8').toString('base64url');
    return `${this.baseUrl}/media/external/${this.sign(encoded)}/${encoded}`;
  }

  /** Returns the original address when the signature is ours. */
  verify(signature: string, encodedUrl: string): string | null {
    const expected = Buffer.from(this.sign(encodedUrl));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    return Buffer.from(encodedUrl, 'base64url').toString('utf8');
  }

  /** Describes media whose response is already open. Consumes the body. */
  async describe(url: string, response: SafeResponse): Promise<EmbedMedia | null> {
    const contentType = contentTypeOf(response);
    const kind = mediaKindOf(contentType);
    if (response.status !== 200 || !kind) {
      response.body.destroy();
      return null;
    }
    const media: EmbedMedia = { url, proxy_url: this.proxyUrl(url), content_type: contentType, flags: 0 };
    if (kind === 'image') {
      const head = await readBody(response, PROBE_BYTES);
      const { width, height } = await new Bun.Image(head).metadata();
      return {
        ...media,
        width,
        height,
        flags: contentType === 'image/gif' || head.subarray(0, 64).includes('ANIM') ? EMBED_MEDIA_IS_ANIMATED : 0,
      };
    }
    response.body.destroy();
    // Clients hide videos without a size, and reading it would mean parsing the container.
    return kind === 'video' ? { ...media, width: 1280, height: 720 } : media;
  }

  /** Looks up type and size of a media URL, or null when it cannot be shown. */
  async probe(url: string): Promise<EmbedMedia | null> {
    try {
      return await this.describe(url, await this.fetch(url));
    } catch {
      return null;
    }
  }
}
