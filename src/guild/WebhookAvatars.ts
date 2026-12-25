// SPDX-License-Identifier: AGPL-3.0-or-later

import { readBody } from '../core/SafeFetch';
import type { AppDatabase } from '../db/Database';
import type { AssetService } from '../media/AssetService';
import { type ExternalMediaService, parseHttpUrl } from '../media/ExternalMediaService';

const MAX_BYTES = 10 * 1024 * 1024;
const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED = 500;

/** Stores the pictures that webhook messages name with `avatar_url`. */
export class WebhookAvatars {
  private readonly cache = new Map<string, { hash: string | null; expiresAt: number }>();

  constructor(
    private readonly db: AppDatabase,
    private readonly assets: AssetService,
    private readonly media?: ExternalMediaService,
  ) {}

  /** Returns the hash of the stored picture, or null when the address has no usable one. The message is sent either way. */
  async fetch(webhookId: string, address: string): Promise<string | null> {
    const url = parseHttpUrl(address)?.toString();
    if (!url || !this.media) return null;
    const key = `${webhookId}:${url}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.hash;

    const hash = await this.download(this.media, webhookId, url).catch(() => null);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { hash, expiresAt: Date.now() + (hash ? FOUND_TTL_MS : MISSING_TTL_MS) });
    return hash;
  }

  private async download(media: ExternalMediaService, webhookId: string, url: string): Promise<string | null> {
    const response = await media.fetch(url);
    if (response.status !== 200) {
      response.body.destroy();
      return null;
    }
    const image = await this.assets.process('avatar', (await readBody(response, MAX_BYTES)).toString('base64'), 'avatar_url');
    await this.assets.save(`avatars/${webhookId}/${image.hash.replace(/^a_/, '')}`, image);
    return image.hash;
  }

  /** Whether messages still show this picture, so its file has to stay when the webhook gets another one. */
  isShownByMessage(webhookId: string, hash: string | null): boolean {
    return (
      hash !== null &&
      this.db.sqlite.query('SELECT 1 FROM messages WHERE webhook_id = ? AND webhook_avatar_hash = ? LIMIT 1').get(webhookId, hash) !== null
    );
  }

  /** Makes the next message fetch its picture again, since changing the webhook's own picture may have removed the file. */
  forget(webhookId: string): void {
    for (const key of this.cache.keys()) if (key.startsWith(`${webhookId}:`)) this.cache.delete(key);
  }
}
