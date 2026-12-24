// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ExternalMediaService } from '../media/ExternalMediaService';
import { parseHttpUrl } from '../media/ExternalMediaService';
import type { Embed } from '../media/LinkPreviewService';

const API_URL = 'https://api.klipy.com';
const TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 200;
const MAX_CATEGORIES = 24;
const RESULT_LIMIT = 50;
const SIZE_PREFIXES = { hd: '', md: 'medium', sm: 'tiny', xs: 'nano' } as const;
const FORMATS = ['webm', 'mp4', 'webp', 'gif'] as const;
const FORMAT_PREFERENCE = [
  'webm', 'mp4', 'webp', 'gif', 'mediumgif', 'tinywebm', 'tinymp4', 'tinygif', 'nanowebm', 'nanomp4', 'nanogif',
  'loopedmp4', 'mediummp4', 'mediumwebm', 'mediumwebp', 'nanowebp', 'tinywebp',
];
const LANGUAGES = new Set(
  'ar be bn ca cs da de el en es fa fi fil fr he hi hr hu id it ja ko ms nl no pl pt ro ru sk sq sv th tr uk ur vi zh'.split(' '),
);

export interface GifMedia {
  src: string;
  proxy_src: string;
  width: number;
  height: number;
}

export interface Gif extends GifMedia {
  id: string;
  slug: string;
  provider: 'klipy';
  title: string;
  url: string;
  media: Record<string, GifMedia>;
}

export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

type Json = Record<string, unknown>;
const asRecord = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function toKlipyLocale(locale: string | undefined): string {
  const [language, region] = (locale ?? '').split(/[-_]/);
  if (!language || !LANGUAGES.has(language.toLowerCase())) return 'en_US';
  return region ? `${language.toLowerCase()}_${region.toUpperCase()}` : language.toLowerCase();
}

export function parseKlipyShareUrl(url: URL): { resource: 'gifs' | 'clips'; slug: string } | null {
  if (!/^(www\.)?klipy\.com$/.test(url.hostname)) return null;
  const [kind, slug] = url.pathname.split('/').filter(Boolean);
  if (!slug || !/^(gif|clip)s?$/.test(kind ?? '')) return null;
  return { resource: kind!.startsWith('clip') ? 'clips' : 'gifs', slug: decodeURIComponent(slug) };
}

/** GIF search through Klipy, the provider official Fluxer servers use. Off without an API key. */
export class GifService {
  private readonly cache = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly media: ExternalMediaService;
  private readonly apiKey: string;
  private readonly fetchFn: FetchLike;

  constructor(deps: { media: ExternalMediaService; apiKey: string; fetchFn?: FetchLike }) {
    this.media = deps.media;
    this.apiKey = deps.apiKey.trim();
    this.fetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init));
  }

  get enabled(): boolean {
    return this.apiKey.length > 0;
  }

  async search(query: string, locale?: string): Promise<Gif[]> {
    return this.list('search', { q: query, locale: toKlipyLocale(locale), limit: String(RESULT_LIMIT) });
  }

  async trending(locale?: string): Promise<Gif[]> {
    return this.list('featured', { locale: toKlipyLocale(locale), limit: String(RESULT_LIMIT) });
  }

  async suggest(query: string, locale?: string): Promise<string[]> {
    if (!this.enabled) return [];
    const { results } = await this.call('autocomplete', { q: query, locale: toKlipyLocale(locale) });
    return asArray(results).filter((entry): entry is string => typeof entry === 'string');
  }

  async featured(locale?: string) {
    if (!this.enabled) return { gifs: [], categories: [] };
    const [gifs, { tags }] = await Promise.all([
      this.trending(locale),
      this.call('categories', { locale: toKlipyLocale(locale), type: 'featured' }),
    ]);
    const names = new Set(
      asArray(tags)
        .map((tag) => asRecord(tag).searchterm)
        .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
        .map((name) => name.trim()),
    );
    const categories = await Promise.all(
      [...names].slice(0, MAX_CATEGORIES).map(async (name) => {
        const params = { q: name, locale: toKlipyLocale(locale), limit: '1' };
        const gif = (await this.list('search', params).catch(() => []))[0] ?? null;
        return { name, src: gif?.src ?? '', proxy_src: gif?.proxy_src ?? '', gif };
      }),
    );
    return { gifs, categories };
  }

  async registerShare(id: string, query: string, locale?: string): Promise<void> {
    if (!this.enabled) return;
    await this.request(this.searchUrl('registershare', { id, q: query, locale: toKlipyLocale(locale) }));
  }

  /** Looks up a `klipy.com/gifs/...` address, or null when it is something else. */
  async resolveShareUrl(url: URL): Promise<Gif | null> {
    const share = parseKlipyShareUrl(url);
    if (!share || !this.enabled) return null;
    const address = `${API_URL}/api/v1/${encodeURIComponent(this.apiKey)}/${share.resource}/items?slugs=${encodeURIComponent(share.slug)}`;
    const items = asArray(asRecord((await this.cached(address)).data).data);
    return items.length > 0 ? this.toGif(items[0], share.slug) : null;
  }

  /** Link preview for shared GIFs: a looping video instead of a page card. */
  async previewShareUrl(url: URL): Promise<Embed | null | undefined> {
    if (!this.enabled || !parseKlipyShareUrl(url)) return undefined;
    const gif = await this.resolveShareUrl(url);
    if (!gif) return null;
    const pick = (...formats: string[]) => {
      const found = formats.map((format) => gif.media[format]).find(Boolean);
      return found && { url: found.src, proxy_url: found.proxy_src, width: found.width, height: found.height, flags: 0 };
    };
    return {
      type: 'gifv',
      url: url.toString(),
      provider: { name: 'KLIPY', url: 'https://klipy.com' },
      thumbnail: pick('webp', 'gif', 'mediumwebp', 'mediumgif', 'tinywebp', 'tinygif'),
      video: pick('webm', 'mp4', 'mediumwebm', 'mediummp4', 'tinywebm', 'tinymp4'),
    };
  }

  private async list(endpoint: string, params: Record<string, string>): Promise<Gif[]> {
    if (!this.enabled) return [];
    const { results } = await this.call(endpoint, { ...params, media_filter: FORMAT_PREFERENCE.join(',') });
    return asArray(results)
      .map((item) => this.toGif(item))
      .filter((gif): gif is Gif => gif !== null);
  }

  private searchUrl(endpoint: string, params: Record<string, string>): string {
    const query = new URLSearchParams({
      client_key: 'nanofluxer',
      contentfilter: 'low',
      key: this.apiKey,
      country: 'US',
      ...params,
    });
    return `${API_URL}/v2/${endpoint}?${query}`;
  }

  private call(endpoint: string, params: Record<string, string>): Promise<Json> {
    return this.cached(this.searchUrl(endpoint, params));
  }

  private async cached(url: string): Promise<Json> {
    const hit = this.cache.get(url);
    if (hit && hit.expiresAt > Date.now()) return hit.value as Json;
    const value = asRecord(await (await this.request(url)).json());
    if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(url, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    return value;
  }

  private async request(url: string): Promise<Response> {
    // The address contains the API key, so it must not end up in an error message.
    const response = await this.fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
    if (!response?.ok) throw new Error(`GIF provider request failed (${response?.status ?? 'no response'})`);
    return response;
  }

  private toMedia(entry: unknown, meta?: unknown): GifMedia | null {
    const record = asRecord(entry);
    const src = parseHttpUrl(typeof entry === 'string' ? entry : record.url)?.toString();
    if (!src) return null;
    const dims = asArray(record.dims);
    const size = (key: 'width' | 'height', index: number) =>
      Math.trunc(Number(record[key] ?? dims[index] ?? asRecord(meta)[key] ?? 0)) || 0;
    return { src, proxy_src: this.media.proxyUrl(src), width: size('width', 0), height: size('height', 1) };
  }

  private toGif(input: unknown, fallbackSlug?: string): Gif | null {
    const item = asRecord(input);
    const media: Record<string, GifMedia> = {};
    const add = (key: string, entry: unknown, meta?: unknown) => {
      const found = this.toMedia(entry, meta);
      if (found && !media[key]) media[key] = found;
    };
    const file = asRecord(item.file);
    for (const [size, prefix] of Object.entries(SIZE_PREFIXES)) {
      for (const format of FORMATS) add(`${prefix}${format}`, asRecord(file[size])[format]);
    }
    for (const format of FORMATS) add(format, file[format], asRecord(item.file_meta)[format]);
    for (const format of FORMAT_PREFERENCE) add(format, asRecord(item.media_formats)[format]);

    const top = FORMAT_PREFERENCE.map((format) => media[format]).find(Boolean);
    const shareUrl = parseHttpUrl(item.itemurl);
    const share = shareUrl && parseKlipyShareUrl(shareUrl);
    const slug = (typeof item.slug === 'string' && item.slug.trim()) || share?.slug || fallbackSlug || String(item.id ?? '');
    if (!top || !slug) return null;
    return {
      id: slug,
      slug,
      provider: 'klipy',
      title: typeof item.title === 'string' ? item.title : '',
      url: `https://klipy.com/${share?.resource ?? 'gifs'}/${encodeURIComponent(slug)}`,
      ...top,
      media,
    };
  }
}
